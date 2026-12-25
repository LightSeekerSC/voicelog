import { store } from './store.js';
import { Mic } from './mic.js';
import { sentences, continues } from './engine/text.js';
import { Speakers } from './engine/speakers.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const framed = self !== top;   // opened inside a claude.ai page, which cannot install or work offline
const mb = (n) => `${Math.round(n / 1e6)} MB`;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const span = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, t = String(Math.floor(s % 60)).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${t}` : `${m}:${t}`; };

let session = null;          // { id, names, voices, seconds, updated, first }
let lines = [];              // oldest first
let engineReady = false, listening = false, resumedAt = 0, savedSeconds = 0, lostAt = 0, behind = 0;
let finishing = null;       // a promise while the last words are being written after Stop
let saving = Promise.resolve();

// ---------- saving ----------
const save = (work) => { saving = saving.then(work).catch((e) => { console.error(e); notice('Could not save to this device. Free up some storage, and share a copy of this transcript now.'); }); return saving; };
const saveSession = () => { const s = { ...session }; return save(() => store.saveSession(s)); };
const saveLines = (list) => { const copy = list.map((l) => ({ ...l })); return save(() => store.saveLines(copy)); };

// ---------- engine ----------
// Phones that run out of memory close the page without an error. If that happens twice in a row while the
// high-accuracy engine is loading, use the light one instead of failing forever.
let engine = localStorage.engine ?? 'best';
function useLight() { localStorage.engine = 'light'; localStorage.fellBack = '1'; localStorage.removeItem('loading'); location.reload(); }
const worker = new Worker('worker.js', { type: 'module' });
const send = (type, data = {}, transfer = []) => worker.postMessage({ type, ...data }, transfer);
const waiting = {};
const reply = (type) => new Promise((ok) => { waiting[type] = ok; });

const handlers = {
  checked({ left, total, old }) {
    if (!left) return prepare();
    showWelcome(left, total, old);
  },
  unfit() { useLight(); },
  progress({ done, total }) {
    $('bar').firstElementChild.style.width = `${(100 * done) / total}%`;
    $('bar-text').textContent = `${mb(done)} of ${mb(total)}. Keep this screen open.`;
  },
  loading() {
    localStorage.loading = +(localStorage.loading ?? 0) + 1;
    $('bar-text').textContent = 'Starting the speech engine…'; $('state').textContent = 'Getting ready…'; },
  ready() {
    engineReady = true; localStorage.removeItem('loading');
    if (localStorage.fellBack) { localStorage.removeItem('fellBack'); notice('This phone could not run the high-accuracy engine, so Voicelog is using the light one.'); }
    $('welcome').hidden = true; $('controls').hidden = false; $('record').disabled = false;
    $('state').textContent = 'Not listening';
    send('max', { value: +$('max').value });
    draw();
  },
  lines({ lines: fresh, voices, behind: b }) {
    if (!session) return;
    fresh = fresh.filter((l) => !deleted.has(l.speaker)); // written just before its voice was deleted
    behind = b; known = null;
    $('preview').hidden = true;
    for (const l of fresh) { l.session = session.id; lines.push(l); append(l); }
    session.voices = without(voices); session.updated = Date.now(); session.seconds = elapsed();
    if (sticky && listening && onScreen > LIVE * 1.6) { limit = LIVE; draw(); }
    if (fresh.length) { session.first ||= fresh[0].text.slice(0, 90); saveLines(fresh); people(); }
    saveSession(); follow();
  },
  preview({ text }) { if (listening && text) { $('preview').textContent = `${text} …`; $('preview').hidden = false; follow(); } },
  relabel({ merged, moved }) {
    const changed = [];
    for (const [from, into] of merged) {
      for (const l of lines) if (l.speaker === from) { l.speaker = into; changed.push(l); }
      if (session.names[from]) { session.names[into] ||= session.names[from]; delete session.names[from]; }
    }
    for (const [id, voice] of moved) { const l = lines.find((x) => x.id === id); if (l) { l.speaker = voice; changed.push(l); } }
    if (changed.length) { saveLines(changed); saveSession(); draw(); }
  },
  behind({ seconds }) { behind = seconds; if (finishing) status(); },
  error({ message }) {
    if (!engineReady) {
      $('download').disabled = false; $('download').hidden = false; $('download').textContent = 'Try again'; $('welcome').hidden = false; $('controls').hidden = true;
      $('bar-text').hidden = false; $('bar-text').textContent = /quota|storage/i.test(message) ? 'Not enough free storage. Clear about 400 MB on this phone and try again.' : `That didn’t work: ${message}`;
    } else notice(`Something went wrong while transcribing: ${message}`);
  },
};
const receive = (data) => { handlers[data.type]?.(data); waiting[data.type]?.(data); delete waiting[data.type]; };
// While a finger is on the screen the page holds still, so nothing moves or is replaced under it.
let touching = false, failsafe, queue = [];
const release = () => { clearTimeout(failsafe); touching = false; const q = queue; queue = []; q.forEach(receive); };
addEventListener('touchstart', () => { touching = true; clearTimeout(failsafe); failsafe = setTimeout(release, 8000); }, { passive: true, capture: true });
for (const end of ['touchend', 'touchcancel']) addEventListener(end, (e) => { if (!e.touches.length) { clearTimeout(failsafe); failsafe = setTimeout(release, 350); } }, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) release(); });
worker.onmessage = ({ data }) => { if (touching && /lines|preview|relabel/.test(data.type)) queue.push(data); else { if (queue.length && data.type === 'stopped') release(); receive(data); } };
worker.onerror = () => handlers.error({ message: 'The speech engine stopped. This app needs iOS 16.4 or newer, or a current version of Chrome.' });

function prepare() { $('controls').hidden = false; $('record').disabled = true; $('state').textContent = 'Getting ready…'; draw(); send('prepare', { engine }); }

// ---------- first run ----------
// Android can install from a button. Apple gives web apps no such button, so iPhones get the exact steps instead.
let installEvent, done = installed;
const steps = () => (iphone
  ? ['Open this page in Safari, if it isn’t already.', 'Tap the Share button, the square with an arrow. On some iPhones it is behind the ••• button.', 'Scroll down and tap Add to Home Screen, then Add.', 'Open Voicelog from its new icon.']
  : ['Open this page in Chrome, if it isn’t already.', 'Tap the ⋮ menu.', 'Tap Install app, or Add to Home screen and then Install.', 'Open Voicelog from its new icon.']);
function offerInstall() {
  const offer = !done && !framed;
  $('install').hidden = !offer;
  $('install-strip').hidden = !offer || listening || !engineReady;
  $('install-now').hidden = !installEvent; $('install-steps').hidden = !!installEvent;
}
function installHelp() {
  $('install-steps').replaceChildren(...steps().map((t) => el('li', { textContent: t })));
  offerInstall();
  if (!$('install-help').open) $('install-help').showModal();
}
async function install() {
  if (!installEvent) return installHelp();
  const e = installEvent; installEvent = null; // the browser allows each offer to be used once
  $('install-help').close();
  await e.prompt();
  if ((await e.userChoice).outcome === 'accepted') done = true;
  offerInstall();
}
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; offerInstall(); });
addEventListener('appinstalled', () => { done = true; $('install-help').close(); offerInstall(); if (!listening) notice('Installed. Open Voicelog from its new icon.'); });
for (const id of ['install', 'install-strip', 'install-now']) $(id).onclick = install;
$('install-close').onclick = () => $('install-help').close();
$('install-link').onclick = async () => {
  try { await navigator.clipboard.writeText(new URL('./#install', document.baseURI).href); $('install-link').textContent = 'Link copied'; } catch { $('install-link').textContent = 'Copying was blocked'; }
  setTimeout(() => { $('install-link').textContent = 'Copy install link'; }, 2000);
};

function showWelcome(left, total, old) {
  $('welcome').hidden = false; $('empty').hidden = true;
  const first = iphone && !installed && !framed;
  offerInstall();
  $('welcome-text').textContent = first
    ? 'Install Voicelog first. iPhones keep the app’s storage separate from Safari’s, so a download made here would have to be repeated.'
    : `Voicelog does all its listening on this phone, so it is free and private${framed ? '' : ' and works offline'}. It needs one download of ${mb(total)}. Use Wi-Fi if you can.`;
  if (left < total && !first) $('welcome-text').textContent = old ? `A much more accurate speech engine is ready. It needs a download of ${mb(left)}. Use Wi-Fi if you can.` : `${mb(left)} of the speech engine is still to download. Use Wi-Fi if you can.`;
  if (localStorage.fellBack) $('welcome-text').textContent = `This phone could not run the high-accuracy engine. The light one needs a download of ${mb(left)}.`;
  $('later').hidden = !old;
  $('download').textContent = old ? 'Get the better engine' : first ? 'Use it in Safari instead' : left < total ? 'Finish download' : 'Download speech engine';
}
$('download').onclick = () => {
  $('download').hidden = true;
  $('bar').hidden = $('bar-text').hidden = false; $('bar-text').textContent = 'Starting download…';
  navigator.storage?.persist?.(); $('later').hidden = true;
  send('prepare', { engine });
};
$('later').onclick = () => { engine = 'light'; $('welcome').hidden = true; prepare(); };

// ---------- listening ----------
const mic = new Mic({
  onLevel: (peak) => $('record').style.setProperty('--level', Math.min(1, Math.sqrt(peak) * 1.2).toFixed(2)),
  onPort: (port, rate) => send('mic', { port, rate }, [port]),
  onState(state) {
    if (state === 'on') {
      if (lostAt && Date.now() - lostAt > 3000) mark(`${clock(lostAt)}: microphone unavailable for ${span((Date.now() - lostAt) / 1000)}`);
      lostAt = 0; notice(awakeWarning());
    } else if (!lostAt) { lostAt = mic.heardAt; notice('The microphone was interrupted. Reconnecting…'); }
    status();
  },
});
const awakeWarning = () => (mic.awake === false ? 'The app can’t keep the screen on here. Turn off auto-lock in your phone’s display settings while you record.' : '');
const elapsed = () => savedSeconds + (listening ? (Date.now() - resumedAt) / 1000 : 0);

async function start() {
  $('record').disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(), { name: 'Insecure' });
    const fresh = !session;
    session ??= { id: Date.now(), names: {}, seconds: 0, updated: Date.now(), first: '' };
    send('begin', { voices: session.voices, nextItem: 1 + lines.reduce((n, l) => (l.gap ? n : Math.max(n, l.id)), 0) });
    lostAt = 0; savedSeconds = session.seconds;
    try { await mic.start(); } catch (e) { if (fresh) session = null; throw e; }
    listening = true; resumedAt = Date.now(); limit = LIVE;
    await saveSession();
    notice(awakeWarning());
  } catch (e) {
    notice({ NotAllowedError: framed ? 'If you just allowed the microphone, tap Start again. It is not available inside the Claude app: open this page in Safari or Chrome instead.' : 'Voicelog can’t use the microphone. Allow it in your phone’s settings for this app, then tap Start.', NotFoundError: 'No microphone was found.', Insecure: 'The microphone only works when the app is opened from a secure https:// address.' }[e.name] ?? `Couldn’t start listening: ${e.message}`);
  }
  $('record').disabled = false;
  draw(); status(); follow(true);
}

async function stop() {
  savedSeconds = session.seconds = elapsed(); listening = false;
  let finished; finishing = new Promise((ok) => { finished = ok; });
  $('dark').hidden = true; $('preview').hidden = true;
  mic.stop();
  const done = reply('stopped');
  send('stop');
  status();
  const { voices } = await done;
  finishing = null; behind = 0;
  session.voices = without(voices); session.updated = Date.now();
  $('preview').hidden = true; $('dark').hidden = true; notice('');
  if (lines.length) await saveSession(); else { const id = session.id; session = null; await save(() => store.removeSession(id)); }
  $('record').style.removeProperty('--level');
  draw(); status(); finished();
}
$('record').onclick = () => (finishing ? (send('skip'), receive({ type: 'stopped', voices: session.voices })) : listening ? stop() : start());

function status(text) {
  $('record').setAttribute('aria-pressed', listening);
  $('record').lastElementChild.textContent = finishing ? 'Skip' : listening ? 'Stop' : session ? 'Resume' : 'Start';
  $('time').textContent = $('dark-time').textContent = span(session ? (listening ? elapsed() : session.seconds) : 0);
  const now = text ?? (finishing ? `Writing the last ${behind > 1 ? `${Math.round(behind)} s` : 'words'}…` : !listening ? 'Not listening' : lostAt ? 'Reconnecting…' : behind > 6 ? `Catching up, ${Math.round(behind)} s behind` : 'Listening');
  if (engineReady) $('state').textContent = now;
  $('dark-state').textContent = now;
  $('dim').hidden = !listening; $('fresh').hidden = listening || !!finishing || !session; $('open-share').hidden = !lines.length;
  offerInstall();
}
setInterval(() => { if (listening) status(); }, 1000);
setInterval(() => { if (listening) { session.seconds = elapsed(); saveSession(); } }, 15000);
$('dim').onclick = () => { $('dark').hidden = false; };
$('dark').onclick = () => { $('dark').hidden = true; follow(true); };
$('fresh').onclick = () => openSession(null);

function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
function mark(text) {
  const id = 1e9 + Date.now() % 1e9; // far above spoken lines, so it never collides with one
  const l = { session: session.id, id, gap: text, at: Date.now(), until: Date.now() };
  lines.push(l); append(l); saveLines([l]);
}

// ---------- transcript ----------
const nameOf = (id) => session?.names[id] || `Voice ${numberOf(id)}`;
// Numbers of deleted voices are not handed to anyone else, so "Voice 3" stays Voice 3 when Voice 2 is deleted.
const numberOf = (id) => { let n = voiceList().indexOf(id) + 1; if (!n) return id; for (const gone of session?.skipped ?? []) if (n >= gone) n++; return n; };
let known = null;            // cached, because long transcripts have thousands of lines
const voiceList = () => { if (!known) { const s = new Set(); for (const l of lines) if (!l.gap) s.add(l.speaker); known = [...s]; } return known; };
const LIVE = 250;            // while listening, only the latest lines stay on screen; all of them stay saved
let limit = Infinity, onScreen = 0;
const colour = (id) => (id - 1) % 8;
let lastTurn = null;

function append(l) {
  $('empty').hidden = true; onScreen++;
  if (l.gap) { $('log').append(el('div', { className: 'gap', textContent: l.gap })); lastTurn = null; return; }
  if (!lastTurn || lastTurn.speaker !== l.speaker || l.at - lastTurn.until > 60000) {
    const p = el('div', { className: 'words' });
    const node = el('section', { className: 'turn' },
      el('header', {}, el('button', { type: 'button', textContent: nameOf(l.speaker), onclick: () => editPerson(l.speaker) }), el('time', { textContent: clock(l.at) })), p);
    node.dataset.c = colour(l.speaker);
    $('log').append(node);
    lastTurn = { speaker: l.speaker, p };
  }
  // One sentence per row. A pause can cut a sentence in two; the second half joins the row it belongs to.
  for (const text of sentences(l.text)) {
    const s = el('span', { textContent: text, tabIndex: 0, onclick: () => editLine(l), onkeydown: (e) => { if (e.key === 'Enter') editLine(l); } });
    s.setAttribute('role', 'button');
    if (lastTurn.row && continues(lastTurn.text, text)) lastTurn.row.append(' ', s);
    else { lastTurn.row = el('div', { className: 'row-text' }, s); lastTurn.p.append(lastTurn.row); }
    lastTurn.text = text;
  }
  lastTurn.until = l.until;
}
function draw() {
  $('log').replaceChildren(); lastTurn = null; known = null; onScreen = 0;
  const hidden = Math.max(0, lines.length - limit);
  if (hidden) $('log').append(el('button', { type: 'button', className: 'earlier', textContent: `Show ${hidden} earlier lines`, onclick() { const from = box.scrollHeight - box.scrollTop; limit = Infinity; sticky = false; draw(); box.scrollTop = box.scrollHeight - from; } }));
  for (const l of hidden ? lines.slice(hidden) : lines) append(l);
  $('empty').hidden = !!lines.length || listening || !$('welcome').hidden;
  $('title').textContent = session ? new Date(session.id).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : 'Voicelog';
  people(); if (engineReady) status(); follow();
}
function people() {
  const ids = voiceList(), key = ids.map((id) => `${id}:${session?.names[id] ?? ''}`).join('|');
  $('open-share').hidden = !lines.length;
  if (key === $('people').dataset.key) return;
  $('people').dataset.key = key;
  $('people').hidden = !ids.length;
  $('people').replaceChildren(...ids.map((id) => chip(id, () => editPerson(id), session.names[id] || `Name ${nameOf(id).toLowerCase()}`)));
}
function chip(id, onclick, label = nameOf(id)) { const b = el('button', { type: 'button', textContent: label, onclick }); b.dataset.c = colour(id); return b; }

let sticky = true;
const box = $('scroll');
box.addEventListener('scroll', () => { sticky = box.scrollHeight - box.scrollTop - box.clientHeight < 40; $('to-live').hidden = sticky || !listening; }, { passive: true });
function follow(force) { if (force) sticky = true; if (sticky && !touching) box.scrollTop = box.scrollHeight; }
$('to-live').onclick = () => follow(true);

// ---------- fixing names and lines ----------
let deleted = new Set();     // voices deleted since this transcript was opened
const without = (saved) => saved && { ...saved, voices: saved.voices.filter(([id]) => !deleted.has(id)) };
/** Tells the running engine, and also the saved voices, which are what Resume starts from. */
function teach(type, data, change) {
  send(type, data);
  if (!session.voices) return;
  const s = new Speakers(); s.load(session.voices); change(s); session.voices = s.save();
}
function deletePerson(id) {
  const gone = lines.filter((l) => !l.gap && l.speaker === id).map((l) => l.id);
  session.skipped = [...(session.skipped ?? []), numberOf(id)].sort((a, b) => a - b);
  deleted.add(id); delete session.names[id];
  lines = lines.filter((l) => l.gap || l.speaker !== id);
  session.first = lines.find((l) => !l.gap)?.text.slice(0, 90) ?? '';
  teach('forget', { id }, (s) => s.forget(id));
  const from = session.id;
  save(() => store.removeLines(from, gone)); saveSession(); draw();
}
function editPerson(id) {
  const d = $('person'), others = voiceList().filter((v) => v !== id);
  $('person-name').value = session.names[id] || ''; $('person-name').placeholder = nameOf(id);
  const said = lines.filter((l) => l.speaker === id).sort((a, b) => b.text.length - a.text.length)[0]?.text ?? '';
  $('person-said').textContent = `They said: “${said.length > 110 ? `${said.slice(0, 110)}…` : said}”`;
  $('person-merge').hidden = !others.length;
  $('person-merge').lastElementChild.replaceChildren(...others.map((o) => chip(o, () => {
    d.close('cancel');
    teach('merge', { from: id, into: o }, (s) => s.merge(id, o));
    handlers.relabel({ merged: [[id, o]], moved: [] });
  })));
  const count = lines.reduce((n, l) => (l.speaker === id ? n + Math.max(1, sentences(l.text).length) : n), 0), many = count === 1 ? '1 line' : `${count} lines`, del = $('person-delete');
  del.textContent = `Delete this voice and its ${many}`; delete del.dataset.armed;
  del.onclick = () => {
    if (!del.dataset.armed) { del.dataset.armed = 1; del.textContent = `Tap again to delete ${many} for good`; return; }
    d.close('cancel'); deletePerson(id);
  };
  $('person-cancel').onclick = () => d.close('cancel');
  d.onclose = () => {
    if (d.returnValue !== 'save') return;
    const name = $('person-name').value.trim();
    if (name) session.names[id] = name; else delete session.names[id];
    saveSession(); draw();
  };
  d.returnValue = 'cancel'; d.showModal();
}
function editLine(l) {
  const d = $('line'), ids = voiceList(), fresh = Math.max(...ids, ...deleted) + 1;
  let who = l.speaker;
  $('line-text').value = l.text;
  const buttons = [...ids, fresh].map((id) => { const b = chip(id, () => { who = id; paint(); }, id === fresh ? 'Someone new' : undefined); b.value = id; return b; });
  const paint = () => buttons.forEach((b) => b.setAttribute('aria-pressed', +b.value === who));
  paint(); $('line-people').replaceChildren(...buttons);
  d.onclose = () => {
    if (d.returnValue === 'delete') { lines = lines.filter((x) => x !== l); save(() => store.removeLine(l.session, l.id)); draw(); return; }
    if (d.returnValue !== 'save') return;
    l.text = $('line-text').value.trim() || l.text;
    if (who !== l.speaker) { l.speaker = who; send('correct', { item: l.id, voice: who }); }
    saveLines([l]); draw();
  };
  d.returnValue = 'cancel'; d.showModal();
}

// ---------- saved transcripts ----------
async function openSession(s) {
  if (listening) await stop();
  if (finishing) { notice('Finishing the last words first…'); await finishing; }
  limit = Infinity; deleted = new Set();
  session = s; lines = s ? (await store.lines(s.id)).sort((a, b) => a.at - b.at) : [];
  notice(''); draw(); box.scrollTop = 0; sticky = true;
}
async function drawHistory() {
  await saving;
  const list = await store.sessions();
  $('sessions').replaceChildren(...list.map((s) => {
    const when = new Date(s.id);
    const pick = el('button', { type: 'button', className: 'pick', onclick: () => { $('history').close(); if (s.id !== session?.id) openSession(s); } },
      `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clock(s.id)} (${span(s.seconds)})`, el('small', { textContent: s.first || 'Nothing said yet' }));
    let armed = false;
    const del = el('button', { type: 'button', className: 'plain', textContent: 'Delete', async onclick() {
      if (!armed) { armed = true; del.textContent = 'Tap to confirm'; setTimeout(() => { armed = false; del.textContent = 'Delete'; }, 3000); return; }
      if (s.id === session?.id) await openSession(null);
      await store.removeSession(s.id); drawHistory();
    } });
    return el('li', {}, pick, del);
  }));
  if (!list.length) $('sessions').append(el('li', { textContent: 'Nothing saved yet.' }));
}
$('open-history').onclick = async () => { await drawHistory(); $('history').showModal(); };
$('close-history').onclick = () => $('history').close();
$('max').value = localStorage.max ?? '0';
$('max').onchange = () => { localStorage.max = $('max').value; send('max', { value: +$('max').value }); };

$('engine').onchange = async () => { localStorage.engine = $('engine').value; localStorage.removeItem('loading'); $('history').close(); if (listening) await stop(); if (finishing) await finishing; await saving; location.reload(); };

$('show-licenses').onclick = async () => {
  try { $('licenses').textContent = await (await fetch('licenses.txt')).text(); $('licenses').hidden = false; $('show-licenses').hidden = true; }
  catch { $('show-licenses').textContent = 'Could not load them. Try again'; }
};

// ---------- sharing ----------
function asText() {
  const out = [new Date(session.id).toLocaleString(), '']; let who, until = 0, last = '';
  for (const l of lines) {
    if (l.gap) { out.push(`[${l.gap}]`, ''); who = null; continue; }
    if (l.speaker !== who || l.at - until > 60000) { out.push('', `${nameOf(l.speaker)} (${clock(l.at)})`); last = ''; }
    for (const s of sentences(l.text)) { if (last && continues(last, s)) out[out.length - 1] += ` ${s}`; else out.push(s); last = s; }
    who = l.speaker; until = l.until;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
$('open-share').onclick = () => $('share').showModal();
$('share-close').onclick = () => $('share').close();
$('share-copy').onclick = async () => { $('share').close(); try { await navigator.clipboard.writeText(asText()); notice('Copied.'); setTimeout(() => { if ($('notice').textContent === 'Copied.') notice(''); }, 2000); } catch { notice('Copying was blocked. Use “Send or save file” instead.'); } };
$('share-send').onclick = async () => {
  $('share').close();
  const d = new Date(session.id), pad = (n) => String(n).padStart(2, '0');
  const file = new File([asText()], `transcript-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`, { type: 'text/plain' });
  if (framed) {
    const downloads = await window.claude?.use?.('downloads');
    if (downloads) { try { await downloads.save({ filename: file.name, data: file }); } catch { /* declined */ } } else notice('Saving files is not available here. Use Copy text instead.');
    return;
  }
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = el('a', { href: URL.createObjectURL(file), download: file.name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

// ---------- start-up ----------
async function boot() {
  if ('serviceWorker' in navigator && !framed) {
    try {
      await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      // The first visit loads without multi-core support; one reload through the service worker turns it on.
      if (!crossOriginIsolated && !sessionStorage.reloaded) { sessionStorage.reloaded = 1; location.reload(); return; }
    } catch (e) { console.warn('offline support unavailable', e); }
  }
  if (engine === 'best' && +(localStorage.loading ?? 0) >= 2) { engine = localStorage.engine = 'light'; localStorage.fellBack = '1'; localStorage.removeItem('loading'); }
  $('engine').value = engine;
  send('check', { engine });
  if (location.hash === '#install' && !installed && !framed) installHelp();
}
boot();
