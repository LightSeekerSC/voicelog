import { store } from './store.js';
import { Mic } from './mic.js';
import { sentences, continues } from './engine/text.js';
import { Speakers, OWN, PERSON, isPerson } from './engine/speakers.js';

const APP = 15;              // version shown to people; must match VERSION in sw.js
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
    localStorage.threads ??= 1; // fast enough, so there is no need to measure again until the next version
    if (localStorage.fellBack) { localStorage.removeItem('fellBack'); notice('This phone could not run the high-accuracy engine, so Voicelog is using the light one.'); }
    $('welcome').hidden = true; $('controls').hidden = false; $('record').disabled = false;
    $('state').textContent = 'Not listening';
    send('max', { value: +$('max').value });
    draw();
  },
  lines({ lines: fresh, voices, behind: b }) {
    if (!session) return;
    fresh = fresh.map((l) => ({ ...l, speaker: now(l.speaker) })).filter((l) => l.speaker); // written just before a voice was joined or deleted
    behind = b;
    $('preview').hidden = true;
    keepVoices(voices); session.updated = Date.now(); session.seconds = elapsed();
    for (const l of fresh) { l.session = session.id; arrive(l.speaker); }
    const before = lines.length; lines.push(...fresh); known = null;
    if (fresh.length && [recycle(), makeWay()].includes(true)) draw(); else for (let i = before; i < lines.length; i++) append(lines[i]);
    if (sticky && listening && onScreen > LIVE * 1.6) { limit = LIVE; draw(); }
    if (fresh.length) { session.first ||= firstWords(); saveLines(fresh); showPeople(); }
    saveSession(); follow();
  },
  // Nobody knows yet whose words these are, so with someone muted they are not shown until that is clear.
  preview({ text, sign }) { if (listening && (text || sign)) { $('preview').textContent = sign || someoneMuted() ? 'Someone is speaking …' : `${text} …`; $('preview').hidden = false; follow(); } },
  relabel({ merged, moved }) { if (engineFor === session?.id) relabel(merged, moved); },
  slow({ later }) { localStorage.threads = 2; if (!later) { localStorage.removeItem('loading'); location.reload(); } },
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

function prepare() { $('controls').hidden = false; $('record').disabled = true; $('state').textContent = 'Getting ready…'; draw(); send('prepare', { engine, threads: +(localStorage.threads ?? 0) }); }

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
  // Drawn in steps and only when it changes, because a screen that never rests costs battery.
  onLevel(peak) {
    const level = $('dark').hidden ? Math.round(Math.min(1, Math.sqrt(peak) * 1.2) * 8) / 8 : 0;
    if (level !== ring) { ring = level; $('record').style.setProperty('--level', level); }
  },
  onPort: (port, rate) => send('mic', { port, rate }, [port]),
  onState(state) {
    if (state === 'on') {
      if (lostAt && Date.now() - lostAt > 3000) mark(`${clock(lostAt)}: microphone unavailable for ${span((Date.now() - lostAt) / 1000)}`);
      lostAt = 0; notice(awakeWarning());
    } else if (!lostAt) { lostAt = mic.heardAt; notice('The microphone was interrupted. Reconnecting…'); }
    status();
  },
});
let ring = 0;
const awakeWarning = () => (mic.awake === false ? 'The app can’t keep the screen on here. Turn off auto-lock in your phone’s display settings while you record.' : '');
const elapsed = () => savedSeconds + (listening ? (Date.now() - resumedAt) / 1000 : 0);

/** What the engine should know: the voices of this transcript, and everyone who has a name. */
function voicesToKnow() {
  for (const p of people.values()) if (!atStart.has(p.id) && !onlyHere(p)) atStart.set(p.id, { ...p });
  // Voices named before Voicelog remembered people belong to those people now.
  for (const [id, name] of Object.entries(session.names)) if (!people.has(+id) && !isPerson(+id) && personNamed(name)) {
    const into = personNamed(name).id;
    if (session.voices) session.voices.voices = session.voices.voices.filter(([v]) => v !== +id);
    gone.set(+id, into); relabel([[+id, into]]);
  }
  const here = new Set(voiceList()), { nextId, voices } = session.voices ?? { nextId: 1, voices: [] };
  engineFor = session.id;
  return { nextId, voices: [...voices.filter(([id]) => !isPerson(id)), ...[...people.keys()].filter(profile).map((id) => [id, { ...profile(id), heard: here.has(id) }])] };
}
async function start() {
  $('record').disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(), { name: 'Insecure' });
    const fresh = !session;
    session ??= { id: Date.now(), names: {}, seconds: 0, updated: Date.now(), first: '' };
    send('begin', { voices: voicesToKnow(), nextItem: 1 + lines.reduce((n, l) => (l.gap ? n : Math.max(n, l.id)), 0) });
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
  keepVoices(voices); session.updated = Date.now();
  $('preview').hidden = true; $('dark').hidden = true; notice('');
  if (lines.length) await saveSession(); else { const id = session.id; session = null; await save(() => store.removeSession(id)); }
  $('record').style.removeProperty('--level'); ring = 0;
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
  $('dim').hidden = !listening; $('fresh').hidden = listening || !!finishing || !session; $('open-share').hidden = !lines.some(isShown);
  offerInstall(); offerUpdate(); choosePreviews();
}
const someoneMuted = () => !!session?.muted?.length || [...people.values()].some((p) => p.muted);
/** Words for an unfinished sentence are the most work per word, so they are only made when someone can see them. */
let previews = 'words';
function choosePreviews() {
  const mode = document.hidden || !$('dark').hidden ? 'off' : localStorage.live === 'off' || someoneMuted() ? 'sign' : 'words';
  if (mode === previews) return;
  previews = mode; send('previews', { mode });
  if (mode === 'off') $('preview').hidden = true;
}
let touchedAt = Date.now();
for (const e of ['pointerdown', 'keydown', 'wheel']) addEventListener(e, () => { touchedAt = Date.now(); }, { passive: true, capture: true });
function dim(on) { $('dark').hidden = !on; choosePreviews(); if (!on) follow(true); }
setInterval(() => {
  const after = +(localStorage.dim ?? 0);
  if (listening && after && Date.now() - touchedAt > after * 60000 && $('dark').hidden && !document.querySelector('dialog[open]')) dim(true);
}, 1000);
setInterval(() => { if (listening) status(); }, 1000);
setInterval(() => { if (listening) { session.seconds = elapsed(); saveSession(); } }, 15000);
$('dim').onclick = () => dim(true);
$('dark').onclick = () => dim(false);
$('fresh').onclick = () => openSession(null);

function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
function mark(text) {
  const id = 1e9 + Date.now() % 1e9; // far above spoken lines, so it never collides with one
  const l = { session: session.id, id, gap: text, at: Date.now(), until: Date.now() };
  lines.push(l); append(l); saveLines([l]);
}

// ---------- who is who ----------
// Unnamed voices belong to one transcript and have a small number. Naming one moves it to a person, whose id is the same in
// every transcript and whose voiceprint is kept, so the engine recognises them next time.
const UNNAMED = 5;           // how many unnamed voices to keep before the one silent longest makes room
const PLACEHOLDER = /^(\?+|n\/?a|(voice|speaker|person|guest)\s*\d*|unknown.*|unnamed.*|someone.*|no ?body|not sure.*|unsure|other|others|tv|television|radio)$/i; // labels, not people
let people = new Map();      // id -> { id, name, sum, seconds, from, last }; from and last are transcript ids
let atStart = new Map();     // the same as they were before this transcript, to undo a wrong match exactly
let gone = new Map();        // voices replaced by another (or by null: deleted), for messages already on their way
let engineFor = 0;           // the transcript the engine is working on
const now = (id) => { while (gone.has(id)) id = gone.get(id); return id; };
const isNamed = (id) => people.has(id) || !!session?.names[id];
const isRetired = (id) => !!session?.retired?.includes(id) && !isNamed(id);
const nameOf = (id) => people.get(id)?.name || session?.names[id] || (isRetired(id) ? 'Unnamed voice' : `Voice ${numberOf(id)}`);
/** Muted voices are still written down, but left out of everything people see, so unmuting brings the words back. */
const isMuted = (id) => !!session?.muted?.includes(id);
const isShown = (l) => !l.gap && !isMuted(l.speaker);
const firstWords = () => lines.find(isShown)?.text.slice(0, 90) ?? '';
const personNamed = (name) => [...people.values()].find((p) => p.name.toLowerCase() === name.toLowerCase());
const savePerson = (p) => { const copy = { ...p }; return save(() => store.savePerson(copy)); };
const profile = (id) => { const p = people.get(id); return p?.sum && { sum: p.sum, seconds: p.seconds }; };
/** Named in this transcript and never heard in another. */
const onlyHere = (p) => p.from === session.id && p.last === session.id;

/** Someone with a name turns up in this transcript. Whoever was muted before starts out muted here too. */
function arrive(id) {
  const p = people.get(id); if (!p) return;
  if (p.muted && !session.names[id] && !isMuted(id)) (session.muted ??= []).push(id);
  session.names[id] = p.name;
}
function setMuted(id, on) {
  const p = people.get(id);
  if (p) { p.muted = on; savePerson(p); }
  if (session) {
    session.muted = [...(session.muted ?? []).filter((v) => v !== id), ...(on ? [id] : [])];
    session.first = firstWords(); saveSession(); draw();
  }
}

/** The lowest number no other unnamed voice is using. Naming a voice frees its number. */
function numberOf(id) {
  const n = session.numbers ??= {};
  if (!n[id]) {
    const used = new Set(voiceList().filter((v) => v !== id && !isNamed(v) && !isRetired(v)).map((v) => n[v]));
    let k = 1; while (used.has(k)) k++;
    n[id] = k;
  }
  return n[id];
}
/** The colour the user picked: for a person in every transcript, for any other voice only in this one. */
const picked = (id) => (isRetired(id) ? undefined : people.get(id)?.colour ?? session?.chosen?.[id]);
/** Otherwise colours go by order of appearance. The last one, grey, is for voices that are not in the conversation (any more). */
function colour(id) {
  if (picked(id) !== undefined) return picked(id);
  if (!session || isRetired(id) || !voiceList().includes(id)) return 7;
  const c = session.colours ??= {};
  if (c[id] === undefined) {
    const used = new Set(voiceList().filter((v) => v !== id && !isRetired(v)).map((v) => picked(v) ?? c[v]));
    let k = 0; while (used.has(k) && k < 6) k++;
    c[id] = used.has(k) ? voiceList().indexOf(id) % 7 : k;
  }
  return c[id];
}
/** A voice whose colour was automatic gives it up when the user has picked it for someone else here. */
function makeWay() {
  const ids = voiceList().filter((v) => !isRetired(v)), taken = new Set(ids.map(picked)), c = session?.colours ?? {};
  let changed = false;
  for (const id of ids) if (picked(id) === undefined && taken.has(c[id])) {
    const used = new Set([...taken, ...ids.map((v) => c[v])]), free = [0, 1, 2, 3, 4, 5, 6].find((k) => !used.has(k) || (!taken.has(k) && !ids.some((v) => picked(v) === undefined && c[v] === k)));
    if (free !== undefined) { c[id] = free; changed = true; }
  }
  return changed;
}
function setColour(id, k) {
  const p = people.get(id);
  if (p) { p.colour = k; savePerson(p); } else (session.chosen ??= {})[id] = k;
  saveSession(); draw();
}
/** An id for a voice the user points out before the engine does. */
const newVoice = () => Math.max(OWN, ...[...voiceList(), ...gone.keys(), ...gone.values()].filter((v) => v > OWN && !isPerson(v))) + 1;

/** Stores what the engine has learned, for this transcript and for the people in it. */
function keepVoices(saved) {
  if (!saved) return;
  session.voices = { ...saved, voices: saved.voices.filter(([id]) => !gone.has(id) && !isRetired(id)) };
  for (const [id, v] of session.voices.voices) {
    const p = people.get(id);
    if (p && p.seconds !== v.seconds) { Object.assign(p, { sum: v.sum, seconds: v.seconds, last: session.id }); savePerson(p); }
  }
}
/** Tells the running engine, and also the saved voices, which are what Resume starts from. */
function teach(type, data, change) {
  if (engineFor === session.id) send(type, data);
  const s = new Speakers(), saved = session.voices ?? { nextId: 1, voices: [] };
  s.load({ ...saved, voices: saved.voices.map(([id, v]) => [id, profile(id) ?? v]) });
  change(s); keepVoices(s.save());
}

function relabel(merged, moved = []) {
  const changed = [];
  for (const [from, into] of merged) {
    for (const l of lines) if (!l.gap && l.speaker === from) { l.speaker = into; changed.push(l); }
    const { names, numbers = {}, colours = {} } = session;
    if (people.has(into)) arrive(into); else if (names[from]) names[into] ||= names[from];
    if (colours[from] !== undefined) colours[into] ??= colours[from];
    if (session.chosen?.[from] !== undefined) { if (!people.has(into)) session.chosen[into] ??= session.chosen[from]; delete session.chosen[from]; }
    delete names[from]; delete numbers[from]; delete colours[from];
    if (names[into]) delete numbers[into];
    if (isMuted(from)) session.muted = [...session.muted.filter((v) => v !== from && v !== into), into];
  }
  for (const [id, voice] of moved) {
    const l = lines.find((x) => x.id === id); if (!l) continue;
    l.speaker = voice; changed.push(l);
    arrive(voice);
  }
  if (changed.length) { session.first = firstWords(); saveLines(changed); saveSession(); draw(); }
}

/** Two voices are one person. */
function join(from, into) {
  const profiles = [...(session.parked ?? []).filter(([id]) => id === from), ...[from, into].filter(profile).map((id) => [id, profile(id)])];
  const p = people.get(into), k = picked(from);
  if (p && !people.has(from) && p.colour === undefined && k !== undefined) { p.colour = k; savePerson(p); }
  if (p && isMuted(from)) { p.muted = true; savePerson(p); }
  gone.delete(into); gone.set(from, into);
  session.retired = session.retired?.filter((id) => id !== from && id !== into); session.parked = session.parked?.filter(([id]) => id !== from);
  teach('join', { from, into, profiles }, (s) => s.join(from, into, profiles));
  relabel([[from, into]]); saveSession(); draw();
}
function addPerson(name, from = session.id) {
  const p = { id: Math.max(Date.now(), PERSON, ...people.keys()) + 1, name, seconds: 0, from, last: from };
  people.set(p.id, p); savePerson(p);
  return p.id;
}
function forgetPerson(id) {
  people.delete(id); atStart.delete(id);
  if (session?.voices) session.voices = { ...session.voices, voices: session.voices.voices.filter(([v]) => v !== id) };
  save(() => store.removePerson(id));
}
/** Takes back what this transcript taught us about someone. */
function restore(id) {
  const p = people.get(id), old = atStart.get(id);
  if (!p) return;
  if (old) { Object.assign(p, { sum: old.sum, seconds: old.seconds, last: old.last }); savePerson(p); } else if (onlyHere(p)) forgetPerson(id);
}
/** The engine took this voice for someone it is not. The words stay, under a voice of their own, which is returned. */
function notThem(id) {
  const into = newVoice(), old = atStart.get(id), p = people.get(id);
  gone.set(id, into);
  if (old || onlyHere(p)) {
    const before = old?.sum && { sum: old.sum, seconds: old.seconds };
    teach('part', { from: id, into, before }, (s) => s.part(id, into, before));
  } else teach('forget', { id }, (s) => s.forget(id));
  restore(id);
  session.muted = session.muted?.filter((v) => v !== id);
  delete session.names[id]; relabel([[id, into]]);
  return into;
}
function deleteVoice(id) {
  const mine = lines.filter((l) => !l.gap && l.speaker === id).map((l) => l.id), from = session.id;
  gone.set(id, null);
  for (const k of ['names', 'numbers', 'colours', 'chosen']) delete session[k]?.[id];
  lines = lines.filter((l) => l.gap || l.speaker !== id);
  session.muted = session.muted?.filter((v) => v !== id);
  session.first = firstWords();
  teach('forget', { id }, (s) => s.forget(id));
  restore(id);
  save(() => store.removeLines(from, mine)); saveSession(); draw();
}
/** Keeps the list of unnamed voices short. The words of a voice that makes room stay in the transcript. */
function recycle() {
  // A muted voice stays, or it would come back as a new one that is not muted.
  const open = voiceList().filter((v) => !isNamed(v) && !isRetired(v) && !isMuted(v)), most = Math.max(UNNAMED, +$('max').value);
  if (open.length <= most) return false;
  const heard = new Map(); for (const l of lines) if (!l.gap) heard.set(l.speaker, l.at);
  open.sort((a, b) => heard.get(a) - heard.get(b));
  for (const id of open.slice(0, open.length - most)) {
    // Its voiceprint is set aside for a while, in case someone names it after all.
    session.parked = [...(session.parked ?? []), ...(session.voices?.voices ?? []).filter(([v]) => v === id)].slice(-20);
    session.retired = [...(session.retired ?? []), id];
    delete session.numbers?.[id]; delete session.colours?.[id]; delete session.chosen?.[id];
    teach('forget', { id }, (s) => s.forget(id));
  }
  return true;
}
async function rename(id, name) {
  const p = people.get(id), same = name ? personNamed(name) : null;
  if (p ? p.name === name : (session.names[id] ?? '') === name) return;
  if (!name) { if (p) notThem(id); else delete session.names[id]; }
  else if (PLACEHOLDER.test(name)) { const v = p ? notThem(id) : id; session.names[v] = name; delete session.numbers?.[v]; }
  else if (!p) return join(id, same?.id ?? addPerson(name));
  else if (same && same !== p) return join(notThem(id), same.id);
  else if (same || onlyHere(p) || await isNewName(p.name, name)) { p.name = session.names[id] = name; savePerson(p); }
  else if (isNewName.answer === 'other') return join(notThem(id), addPerson(name));
  else return;
  saveSession(); draw();
}
/** Changing the name of someone we already knew can mean two things, so ask. */
const isNewName = (old, name) => new Promise((ok) => {
  const d = $('rename');
  $('rename-title').textContent = `Is “${name}” a new name for ${old}?`; $('rename-same').textContent = `Yes, call ${old} “${name}”`;
  d.onclose = () => { isNewName.answer = d.returnValue; ok(d.returnValue === 'rename'); };
  d.returnValue = 'cancel'; d.showModal();
});
/** Reads the people we know. The first time, that is everyone already named in saved transcripts. */
async function loadPeople() {
  people = new Map((await store.people()).map((p) => [p.id, p]));
  if (localStorage.people) return;
  for (const s of await store.sessions()) for (const [id, v] of s.voices?.voices ?? []) {
    const name = s.names[id];
    if (!name || PLACEHOLDER.test(name) || personNamed(name)) continue;
    const p = people.get(addPerson(name, 0)); Object.assign(p, { sum: v.sum, seconds: v.seconds, last: s.id }); savePerson(p);
  }
  await saving; localStorage.people = 1;
}

// ---------- transcript ----------
let known = null;            // cached, because long transcripts have thousands of lines
const voiceList = () => { if (!known) { const s = new Set(); for (const l of lines) if (!l.gap) s.add(l.speaker); known = [...s]; } return known; };
const LIVE = 250;            // while listening, only the latest lines stay on screen; all of them stay saved
let limit = Infinity, onScreen = 0;
let lastTurn = null;

function append(l) {
  $('empty').hidden = true; onScreen++;
  if (l.gap) { $('log').append(el('div', { className: 'gap', textContent: l.gap })); lastTurn = null; return; }
  if (isMuted(l.speaker)) return;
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
  $('log').replaceChildren(); lastTurn = null; known = null; onScreen = 0; makeWay();
  const shown = lines.filter((l) => l.gap || isShown(l)), hidden = Math.max(0, shown.length - limit);
  if (hidden) $('log').append(el('button', { type: 'button', className: 'earlier', textContent: `Show ${hidden} earlier lines`, onclick() { const from = box.scrollHeight - box.scrollTop; limit = Infinity; sticky = false; draw(); box.scrollTop = box.scrollHeight - from; } }));
  for (const l of hidden ? shown.slice(hidden) : shown) append(l);
  $('empty').hidden = !!lines.length || listening || !$('welcome').hidden;
  $('title').textContent = session ? new Date(session.id).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : 'Voicelog';
  showPeople(); if (engineReady) status(); follow();
}
function showPeople() {
  const ids = voiceList().filter((id) => !isRetired(id)), key = ids.map((id) => `${id}:${nameOf(id)}:${isNamed(id)}:${colour(id)}:${isMuted(id)}`).join('|');
  $('open-share').hidden = !lines.some(isShown);
  if (key === $('people').dataset.key) return;
  $('people').dataset.key = key;
  $('people').hidden = !ids.length;
  $('people').replaceChildren(...ids.map((id) => chip(id, () => editPerson(id), isNamed(id) || isMuted(id) ? nameOf(id) : `Name ${nameOf(id).toLowerCase()}`)));
}
function chip(id, onclick, label = nameOf(id)) { const b = el('button', { type: 'button', textContent: isMuted(id) ? `${label} (muted)` : label, className: isMuted(id) ? 'muted' : '', onclick }); b.dataset.c = colour(id); return b; }

let sticky = true;
const box = $('scroll');
box.addEventListener('scroll', () => { sticky = box.scrollHeight - box.scrollTop - box.clientHeight < 40; $('to-live').hidden = sticky || !listening; }, { passive: true });
function follow(force) { if (force) sticky = true; if (sticky && !touching) box.scrollTop = box.scrollHeight; }
$('to-live').onclick = () => follow(true);

// ---------- fixing names and lines ----------
/** Everyone a voice or line could belong to: the voices here, then people from other transcripts. */
const candidates = () => { const here = voiceList().filter((v) => !isRetired(v)); return [...here, ...[...people.values()].filter((p) => !here.includes(p.id)).sort((a, b) => a.name.localeCompare(b.name)).map((p) => p.id)]; };
const COLOURS = ['Blue', 'Orange', 'Green', 'Pink', 'Yellow', 'Teal', 'Purple']; // as in styles.css
function editPerson(id) {
  const d = $('person'), others = candidates().filter((v) => v !== id), was = isNamed(id) ? nameOf(id) : '', familiar = atStart.has(id) && people.has(id);
  $('person-name').value = was; $('person-name').placeholder = nameOf(id);
  const said = lines.filter((l) => l.speaker === id).sort((a, b) => b.text.length - a.text.length)[0]?.text ?? '';
  $('person-said').textContent = `${familiar ? 'Recognized from an earlier transcript. ' : ''}They said: “${said.length > 110 ? `${said.slice(0, 110)}…` : said}”`;
  $('person-not').hidden = !familiar; $('person-not').textContent = `This isn’t ${was}`;
  $('person-not').onclick = () => { d.close('cancel'); notThem(id); saveSession(); };
  $('person-hint').hidden = people.has(id);
  const first = colour(id); let k = first;
  const swatches = COLOURS.map((name, i) => { const b = el('button', { type: 'button', ariaLabel: name, onclick: () => { k = i; paint(); } }); b.dataset.c = i; return b; });
  const paint = () => swatches.forEach((b, i) => b.setAttribute('aria-pressed', i === k));
  paint(); $('person-colour').lastElementChild.replaceChildren(...swatches); $('person-colour').hidden = isRetired(id);
  const mute = $('person-mute'), quiet = isMuted(id);
  mute.hidden = isRetired(id); mute.firstElementChild.textContent = quiet ? 'Unmute this voice' : 'Mute this voice';
  mute.lastElementChild.textContent = quiet ? 'Brings their words back' : 'Hides their words until you unmute';
  mute.onclick = () => d.close('mute');
  $('person-merge').hidden = !others.length;
  $('person-merge').lastElementChild.replaceChildren(...others.map((o) => chip(o, () => {
    d.close('cancel');
    if (people.has(id) && people.has(o)) join(notThem(id), o); else if (people.has(id)) join(o, id); else join(id, o);
  })));
  const count = lines.reduce((n, l) => (l.speaker === id ? n + Math.max(1, sentences(l.text).length) : n), 0), many = count === 1 ? '1 line' : `${count} lines`, del = $('person-delete');
  del.textContent = `Delete this voice and its ${many}`; delete del.dataset.armed;
  del.onclick = () => {
    if (!del.dataset.armed) { del.dataset.armed = 1; del.textContent = `Tap again to delete ${many} for good`; return; }
    d.close('cancel'); deleteVoice(id);
  };
  $('person-cancel').onclick = () => d.close('cancel');
  d.onclose = async () => {
    const how = d.returnValue;
    if (how !== 'save' && how !== 'mute') return;
    await rename(id, $('person-name').value.trim());
    if (k !== first) setColour(now(id), k);
    if (how === 'mute') setMuted(now(id), !quiet);
  };
  d.returnValue = 'cancel'; d.showModal();
}
function editLine(l) {
  const d = $('line'), ids = [...new Set([l.speaker, ...candidates()])], fresh = newVoice();
  let who = l.speaker;
  $('line-text').value = l.text;
  const buttons = [...ids, fresh].map((id) => { const b = chip(id, () => { who = id; paint(); }, id === fresh ? 'Someone new' : undefined); b.value = id; return b; });
  const paint = () => buttons.forEach((b) => b.setAttribute('aria-pressed', +b.value === who));
  paint(); $('line-people').replaceChildren(...buttons);
  d.onclose = () => {
    if (d.returnValue === 'delete') { lines = lines.filter((x) => x !== l); save(() => store.removeLine(l.session, l.id)); draw(); return; }
    if (d.returnValue !== 'save') return;
    l.text = $('line-text').value.trim() || l.text;
    if (who !== l.speaker) {
      l.speaker = who; gone.delete(who);
      arrive(who);
      if (engineFor === session.id) send('correct', { item: l.id, voice: who, profile: profile(who) });
      saveSession();
    }
    saveLines([l]); draw();
  };
  d.returnValue = 'cancel'; d.showModal();
}

// ---------- saved transcripts ----------
async function openSession(s) {
  if (listening) await stop();
  if (finishing) { notice('Finishing the last words first…'); await finishing; }
  limit = Infinity; gone = new Map(); atStart = new Map();
  session = s; lines = s ? (await store.lines(s.id)).sort((a, b) => a.at - b.at) : [];
  notice(''); draw(); box.scrollTop = 0; sticky = true;
}
function confirmed(label, work) {
  let armed = false;
  const b = el('button', { type: 'button', className: 'plain', textContent: label, onclick() {
    if (armed) return work();
    armed = true; b.textContent = 'Tap to confirm'; setTimeout(() => { armed = false; b.textContent = label; }, 3000);
  } });
  return b;
}
async function drawHistory() {
  await saving;
  const list = await store.sessions();
  $('sessions').replaceChildren(...list.map((s) => {
    const when = new Date(s.id);
    const pick = el('button', { type: 'button', className: 'pick', onclick: () => { $('history').close(); if (s.id !== session?.id) openSession(s); } },
      `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clock(s.id)} (${span(s.seconds)})`, el('small', { textContent: s.first || 'Nothing said yet' }));
    const del = confirmed('Delete', async () => {
      if (s.id === session?.id) await openSession(null);
      await store.removeSession(s.id); drawHistory();
    });
    return el('li', {}, pick, del);
  }));
  $('known').hidden = !people.size;
  $('known').lastElementChild.replaceChildren(...[...people.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => el('li', {}, el('span', { textContent: p.muted ? `${p.name} (muted)` : p.name }), ...(p.muted ? [el('button', { type: 'button', className: 'plain', textContent: 'Unmute', onclick() { setMuted(p.id, false); drawHistory(); } })] : []), confirmed('Forget', () => {
    forgetPerson(p.id); if (engineFor && engineFor === session?.id) teach('forget', { id: p.id }, (s) => s.forget(p.id)); drawHistory();
  }))));
  if (!list.length) $('sessions').append(el('li', { textContent: 'Nothing saved yet.' }));
}
$('open-history').onclick = async () => { await drawHistory(); $('history').showModal(); };
$('close-history').onclick = () => $('history').close();
$('open-settings').onclick = () => { offerUpdate(); $('settings').showModal(); };
$('close-settings').onclick = () => $('settings').close();
/** A row with A− and A+ that sets one size, in per cent, and remembers it. */
function sizeControl(id, key, property, steps) {
  const row = $(id), [smaller, larger] = row.querySelectorAll('button');
  let size = steps.includes(+localStorage[key]) ? +localStorage[key] : 100;
  const show = () => {
    document.documentElement.style.setProperty(property, size / 100);
    row.querySelector('output').textContent = `${size}%`;
    smaller.disabled = size === steps[0]; larger.disabled = size === steps.at(-1);
  };
  const change = (by) => () => {
    // Keep the line being read, and the button being tapped, where they are.
    const top = box.getBoundingClientRect().top, line = sticky ? null : [...$('log').querySelectorAll('.words > *')].find((x) => x.getBoundingClientRect().bottom > top);
    const lineAt = line?.getBoundingClientRect().top, buttonAt = smaller.getBoundingClientRect().top;
    size = steps[Math.max(0, Math.min(steps.length - 1, steps.indexOf(size) + by))]; localStorage[key] = size; show();
    if (line) box.scrollTop += line.getBoundingClientRect().top - lineAt; else follow();
    $('settings').scrollTop += smaller.getBoundingClientRect().top - buttonAt;
  };
  smaller.onclick = change(-1); larger.onclick = change(1); show();
}
sizeControl('text-size', 'textSize', '--size', [80, 90, 100, 115, 130, 150, 175, 200]);
sizeControl('button-size', 'buttonSize', '--ui', [90, 100, 115, 130, 150]);
$('live').value = localStorage.live ?? 'on';
$('live').onchange = () => { localStorage.live = $('live').value; choosePreviews(); };
$('auto-dim').value = localStorage.dim ?? '0';
$('auto-dim').onchange = () => { localStorage.dim = $('auto-dim').value; };
$('max').value = localStorage.max ?? '0';
$('max').onchange = () => { localStorage.max = $('max').value; send('max', { value: +$('max').value }); };

$('engine').onchange = async () => { localStorage.engine = $('engine').value; localStorage.removeItem('loading'); $('settings').close(); if (listening) await stop(); if (finishing) await finishing; await saving; location.reload(); };

$('show-licenses').onclick = async () => {
  try { $('licenses').textContent = await (await fetch('licenses.txt')).text(); $('licenses').hidden = false; $('show-licenses').hidden = true; }
  catch { $('show-licenses').textContent = 'Could not load them. Try again'; }
};

// ---------- sharing ----------
function asText() {
  const out = [new Date(session.id).toLocaleString(), '']; let who, until = 0, last = '';
  for (const l of lines) {
    if (isMuted(l.speaker)) continue;
    if (l.gap) { out.push(`[${l.gap}]`, ''); who = null; continue; }
    if (l.speaker !== who || l.at - until > 60000) { out.push('', `${nameOf(l.speaker)} (${clock(l.at)})`); last = ''; }
    for (const s of sentences(l.text)) { if (last && continues(last, s)) out[out.length - 1] += ` ${s}`; else out.push(s); last = s; }
    who = l.speaker; until = l.until;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
$('open-share').onclick = () => { $('share-muted').hidden = !lines.some((l) => !l.gap && isMuted(l.speaker)); $('share').showModal(); };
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

// ---------- updates ----------
// The service worker downloads a new version in the background. It is used once the app is closed, or right away from here.
let registration, updating = false, checkedAt = 0;
function offerUpdate(text) {
  const ready = !!registration?.waiting && !!navigator.serviceWorker.controller;
  $('update-strip').hidden = !ready || listening || !!finishing;
  $('version').textContent = text ?? `Version ${APP}${ready ? '. An update is ready' : ''}`;
  $('update').textContent = ready ? 'Install update' : 'Check for updates';
  $('update').hidden = !registration;
}
function watchForUpdates(r) {
  registration = r; checkedAt = Date.now();
  const follow = (sw) => sw?.addEventListener('statechange', () => offerUpdate());
  follow(r.installing); r.addEventListener('updatefound', () => follow(r.installing));
  // An installed app can stay open for days, so look again when it comes back to the screen.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - checkedAt > 36e5) { checkedAt = Date.now(); r.update().catch(() => {}); } });
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating) location.reload(); });
  offerUpdate();
}
async function installUpdate() {
  if (updating) return;
  updating = true; $('update-strip').textContent = 'Updating…'; $('settings').close();
  if (listening) await stop();
  if (finishing) await finishing;
  await saving;
  registration.waiting?.postMessage('update');
  setTimeout(() => location.reload(), 8000); // in case the switch is never announced
}
$('update-strip').onclick = installUpdate;
$('update').onclick = async () => {
  if (registration.waiting) return installUpdate();
  offerUpdate('Checking…'); $('update').disabled = true;
  try {
    checkedAt = Date.now(); await registration.update();
    const next = registration.installing;
    if (next) {
      offerUpdate('Downloading the update…');
      await new Promise((ok) => { const see = () => { if (next.state !== 'installing') ok(); }; next.addEventListener('statechange', see); see(); });
      offerUpdate(next.state === 'redundant' ? 'The download failed. Try again.' : undefined);
    } else offerUpdate(registration.waiting ? undefined : `Version ${APP} is the latest`);
  } catch { offerUpdate('Couldn’t check. Are you online?'); }
  $('update').disabled = false;
};

// ---------- start-up ----------
async function boot() {
  if ('serviceWorker' in navigator && !framed) {
    try {
      const r = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      // The first visit loads without multi-core support; one reload through the service worker turns it on.
      if (!crossOriginIsolated && !sessionStorage.reloaded) { sessionStorage.reloaded = 1; location.reload(); return; }
      watchForUpdates(r);
    } catch (e) { console.warn('offline support unavailable', e); }
  }
  if (engine === 'best' && +(localStorage.loading ?? 0) >= 2) { engine = localStorage.engine = 'light'; localStorage.fellBack = '1'; localStorage.removeItem('loading'); }
  if (localStorage.version && +localStorage.version !== APP) { const text = `Updated to version ${APP}.`; notice(text); setTimeout(() => { if ($('notice').textContent === text) notice(''); }, 8000); }
  if (+localStorage.version !== APP) localStorage.removeItem('threads'); // measure this phone again
  localStorage.version = APP;
  try { await loadPeople(); } catch (e) { console.error(e); }
  $('engine').value = engine;
  send('check', { engine });
  if (location.hash === '#install' && !installed && !framed) installHelp();
}
boot();
