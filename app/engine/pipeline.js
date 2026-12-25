// Live audio in -> labelled lines out.
//   microphone -> voice activity -> utterances -> who spoke when -> voiceprint -> words
const RATE = 16000, FRAME = 512, LEAD = 10 * RATE;

export const LIMITS = {
  start: 0.5, stop: 0.35,
  pad: 0.5,          // audio kept from just before speech was detected
  pause: 0.55,       // silence that ends an utterance
  shortPause: 0.3,   // silence that ends it once it is already long
  long: 8, max: 9.9, // seconds; the turn model is only reliable on 10 s windows
  minSpeech: 0.2,
  clip: 8,           // seconds of someone's speech used to recognise them
  clipSlow: 4,       // the same on a phone that struggles: half the work, slightly less accurate
  preview: 1.5,      // seconds of speech before the unfinished line is first shown
  previewGrowth: 1.6, // it is refreshed when it has grown this much: each time costs as much as all of it so far
  previewMax: 900,   // ms; if a preview takes longer than this the phone is too slow for them
};

/** Lets waiting messages (new audio, Stop, a tap on a name) in between two heavy steps. */
const breathe = () => new Promise((ok) => setTimeout(ok));

export class Pipeline {
  constructor({ vad, turns, voiceprint, recognizer, speakers, emit, now = () => performance.now() }) {
    Object.assign(this, { vad, turns, voiceprint, recognizer, speakers, emit, now });
    this.inbox = []; this.inboxLength = 0;
    this.pending = new Float32Array(0);
    this.done = [];              // finished utterances waiting for recognition
    this.clock = 0;              // samples heard so far
    this.history = new Float32Array(LEAD); // last 10 s, so voices can be matched across pauses
    this.cur = null;
    this.loudness = 0.05; this.gain = 1;
    this.nextItem = 1; this.lastPreview = 0; this.previewCost = 0;
    this.previews = 'words';     // or 'sign': only say that someone is speaking, or 'off'. Saves battery.
    this.running = null;
  }

  feed(samples) {
    this.inbox.push(samples); this.inboxLength += samples.length;
    this.running ??= this.pump().finally(() => { this.running = null; });
    return this.running;
  }

  /** Seconds of speech captured but not yet written down. */
  get behind() {
    const w = this.writing;
    return (this.inboxLength + (w ? w.audio.length - w.lead : 0) + this.done.reduce((n, u) => n + u.audio.length - u.lead, 0)) / RATE;
  }

  /** Forget whatever has not been written down yet. */
  skip() { this.inbox = []; this.inboxLength = 0; this.done = []; this.cur = null; this.skipped = true; }
  /** Stop for good; nothing more is reported. */
  abandon() { this.skip(); this.dead = true; this.emit = () => {}; }

  async pump() {
    for (;;) {
      await breathe();
      if (this.dead) return;
      if (this.inboxLength + this.pending.length >= FRAME && this.inbox.length) { await this.listen(); continue; }
      if (this.done.length) { this.writing = this.done.shift(); await this.write(this.writing); this.writing = null; continue; }
      if (this.previewDue()) { await this.preview(); continue; }
      return;
    }
  }

  async listen() {
    const joined = new Float32Array(this.pending.length + this.inboxLength);
    joined.set(this.pending);
    let at = this.pending.length;
    for (const c of this.inbox) { joined.set(c, at); at += c.length; }
    this.inbox = []; this.inboxLength = 0;
    let i = 0;
    for (; i + FRAME <= joined.length; i += FRAME) await this.frame(joined.slice(i, i + FRAME));
    this.pending = joined.slice(i);
  }

  /** Slow automatic volume, so someone across the table is heard as well as someone close by. */
  adjust(f) {
    let peak = 0;
    for (const v of f) { const a = Math.abs(v); if (a > peak) peak = a; }
    this.loudness = Math.max(peak, this.loudness * 0.997, 0.02);
    const from = this.gain, to = Math.min(20, Math.max(0.5, 0.5 / this.loudness));
    this.gain = to;
    return f.map((v, i) => Math.max(-1, Math.min(1, v * (from + ((to - from) * i) / f.length))));
  }

  async frame(raw) {
    const f = this.adjust(raw);
    const p = await this.vad.run(f);
    this.history.copyWithin(0, FRAME); this.history.set(f, LEAD - FRAME);
    this.clock += FRAME;
    const L = LIMITS, u = this.cur;
    if (!u) {
      if (p < L.start) return;
      const pad = Math.min(Math.round(L.pad * RATE), this.clock - FRAME);
      // Never reach back into audio that already belongs to the previous utterance.
      const begin = Math.max(this.clock - FRAME - pad, this.lastEnd ?? 0);
      this.cur = { begin, chunks: [this.history.slice(LEAD - (this.clock - begin))], length: this.clock - begin,
        lead: this.history.slice(0, LEAD - (this.clock - begin)), voiced: FRAME, quiet: 0, probs: [p] };
      return;
    }
    u.chunks.push(f); u.length += FRAME; u.probs.push(p);
    if (p >= L.stop) { u.voiced += FRAME; u.quiet = 0; } else u.quiet += FRAME;
    const secs = u.length / RATE, quiet = u.quiet / RATE;
    if (quiet >= L.pause || (secs >= L.long && quiet >= L.shortPause)) this.finish();
    else if (secs >= L.max) this.finish(this.quietest(u));
  }

  /** Nobody paused for 10 s: cut at the softest moment of the last 3 s, not mid-word. */
  quietest(u) {
    const n = Math.floor((3 * RATE) / FRAME), start = u.probs.length - n;
    let best = u.probs.length - 1;
    for (let i = start; i < u.probs.length - 3; i++) if (u.probs[i] < u.probs[best]) best = i;
    return (u.probs.length - 1 - best) * FRAME;
  }

  finish(carry = 0) {
    const u = this.cur;
    if (!u) return;
    this.previewCost *= 0.7; // after a slow spell, let previews have another try
    const all = concat(u.chunks), cut = all.length - carry;
    // Always hand over exactly 10 s: the utterance plus whatever was heard before it.
    const lead = fit(u.lead, LEAD - cut);
    this.cur = null;
    this.lastEnd = u.begin + cut;
    if (u.voiced / RATE >= LIMITS.minSpeech) {
      this.done.push({ begin: u.begin, audio: concat([lead, all.subarray(0, cut)]), lead: lead.length });
    }
    if (carry) {
      const rest = all.slice(cut);
      this.cur = { begin: this.lastEnd, chunks: [rest], length: rest.length, voiced: rest.length, quiet: 0,
        lead: concat([lead, all.subarray(0, cut)]), probs: u.probs.slice(-carry / FRAME) };
    }
  }

  async write({ begin, audio, lead }) {
    const pieces = await this.split(audio, lead);
    const lines = [];
    for (const p of pieces) {
      await breathe();
      if (this.skipped) break;
      const text = tidy(await this.recognizer.run(level(audio.slice(p.from, p.to))));
      if (!text) continue;
      const id = this.nextItem++;
      const speaker = p.print ? this.speakers.assign(id, p.print, p.seconds, p.exclude) : this.speakers.guess();
      p.resolve?.(speaker);
      lines.push({ id, speaker, text, start: (begin + p.from - lead) / RATE, end: (begin + p.to - lead) / RATE });
    }
    // A voice may have been joined to another while we were busy.
    for (const l of lines) l.speaker = this.speakers.items.find((i) => i.id === l.id)?.voice ?? l.speaker;
    this.emit({ type: 'lines', lines });
    const change = this.speakers.refine();
    if (change.merged.length || change.moved.length) this.emit({ type: 'relabel', ...change });
  }

  /** Cuts one utterance wherever the voice changes, and takes a voiceprint for each person in it. */
  async split(audio, lead) {
    const { masks, hop } = await this.turns.run(level(audio));
    const first = Math.floor(lead / hop), n = masks.length;
    const owner = new Int8Array(n).fill(-1);
    let cur = -1;
    for (let i = 0; i < n; i++) {
      const m = masks[i];
      if (m && !(cur >= 0 && m & (1 << cur))) cur = m & 1 ? 0 : m & 2 ? 1 : 2;
      owner[i] = m ? cur : -1;
    }
    let runs = [];
    for (let i = first; i < n; i++) {
      const last = runs[runs.length - 1];
      if (last && (owner[i] < 0 || owner[i] === last.who)) { last.to = i + 1; if (owner[i] >= 0) last.voiced++; }
      else if (owner[i] >= 0) runs.push({ who: owner[i], from: i, to: i + 1, voiced: 1 });
    }
    // A blip shorter than 0.35 s between two stretches of one voice is noise, not a new turn.
    const blip = (0.35 * RATE) / hop;
    runs = runs.filter((r) => r.voiced >= blip || runs.length === 1);
    runs = runs.reduce((a, r) => { const l = a[a.length - 1]; if (l && l.who === r.who) { l.to = r.to; l.voiced += r.voiced; } else a.push({ ...r }); return a; }, []);
    if (!runs.length) runs = [{ who: -1, from: first, to: n, voiced: 0 }];
    runs[0].from = first; runs[runs.length - 1].to = n;
    for (let i = 1; i < runs.length; i++) runs[i - 1].to = runs[i].from;

    const prints = new Map();
    for (const who of new Set(runs.map((r) => r.who))) {
      const solo = who < 0 ? [[lead, audio.length]] : stretches(masks, 1 << who, hop, audio.length);
      const own = solo.reduce((s, [a, b]) => s + Math.max(0, b - Math.max(a, lead)), 0);
      let clip = concat(solo.map(([a, b]) => audio.subarray(a, b)));
      clip = clip.slice(-(this.slow || this.behind > 15 ? LIMITS.clipSlow : LIMITS.clip) * RATE);
      await breathe();
      const t = this.now();
      const print = clip.length >= 0.4 * RATE ? await this.voiceprint.run(clip) : null;
      if (this.now() - t > 1500) this.slow = true;
      prints.set(who, { print, seconds: Math.min(clip.length, own + 2 * RATE) / RATE, voice: null });
    }
    return runs.map((r) => {
      const me = prints.get(r.who), exclude = new Set();
      return {
        from: Math.max(lead, Math.round(r.from * hop)), to: Math.min(audio.length, Math.round(r.to * hop)),
        print: me.print, seconds: me.seconds,
        get exclude() { for (const [w, p] of prints) if (w !== r.who && p.voice != null) exclude.add(p.voice); return exclude; },
        resolve: (v) => { me.voice = v; },
      };
    });
  }

  previewDue() {
    // Previews are a luxury: at most a fifth of the time, and never while finished speech is waiting.
    const u = this.cur;
    if (!u || this.previews === 'off' || u.voiced <= 0.4 * RATE || u.quiet) return false;
    if (this.previews === 'sign') return !u.shown;
    return u.length >= (u.shown ? u.shown * LIMITS.previewGrowth : LIMITS.preview * RATE) && !this.noPreview && this.previewCost < LIMITS.previewMax && this.now() - this.lastPreview > this.previewCost * 4;
  }
  async preview() {
    const t = this.now();
    this.cur.shown = this.cur.length;
    if (this.previews === 'sign') return this.emit({ type: 'preview', text: '', sign: true });
    const text = tidy(await this.recognizer.run(level(concat(this.cur.chunks))));
    this.lastPreview = this.now(); this.previewCost = this.lastPreview - t;
    this.emit({ type: 'preview', text });
  }

  async flush() {
    while (this.running) await this.running;
    if (this.skipped) return;
    this.finish();
    await this.pump();
  }
}

function concat(parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function fit(x, n) {
  if (x.length >= n) return x.slice(x.length - n);
  const out = new Float32Array(n);
  out.set(x, n - x.length);
  return out;
}

function stretches(masks, bit, hop, length) {
  const out = [];
  for (let i = 0; i < masks.length; i++) {
    if (masks[i] !== bit) continue;
    const a = Math.round(i * hop), b = Math.min(length, Math.round((i + 1) * hop)), last = out[out.length - 1];
    if (last && last[1] >= a) last[1] = b; else out.push([a, b]);
  }
  return out;
}

/** Brings quiet, far-away speech up to a normal level. */
function level(x) {
  let peak = 0;
  for (const v of x) { const a = Math.abs(v); if (a > peak) peak = a; }
  const g = Math.min(20, 0.7 / (peak || 1));
  return g > 1.3 ? x.map((v) => v * g) : x;
}

function tidy(text) { return /[\p{L}\p{N}]/u.test(text) ? text.replace(/\s+/g, ' ').trim() : ''; }
