// Decides "which person is this?" as voiceprints arrive, and corrects earlier guesses as it learns more.
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/** Voice ids: 1, 2, 3… from this engine, from OWN up ones the app hands out, from PERSON up people the user named. */
export const OWN = 5e5, PERSON = 1e6;
export const isPerson = (id) => id >= PERSON;
const unit = (v) => { const n = Math.sqrt(dot(v, v)) || 1; return v.map((x) => x / n); };

export const TUNING = {
  // Similarity needed to call it a known voice, by seconds heard. Short clips give blurry voiceprints.
  same: [[1, 0.32], [2, 0.42], [4, 0.54], [6, 0.58]],
  merge: 0.05,      // extra similarity needed before two known voices are joined into one
  remembered: 0.5,  // similarity needed to recognise someone by how they sounded in earlier transcripts
  settled: 0.55,    // the same once they have been heard today, which is the better comparison
  minNew: 1.6,      // seconds of speech needed before we believe in a new person
  minLearn: 1.0,    // shorter clips are labelled but do not reshape a voice's profile
  remember: 600,    // recent utterances kept for correction, so memory stays flat all day
};

export class Speakers {
  constructor(options = {}) {
    this.t = { ...TUNING, ...options };
    this.max = 0;                 // 0 = work it out automatically
    this.voices = new Map();      // id -> { sum, seconds, heard, today: { sum, seconds, center }, then }
    this.items = [];              // { id, voice, print, seconds, sure, learnt }
    this.nextId = 1;
    this.last = null;
  }

  needed(seconds) {
    const c = this.t.same;
    if (seconds <= c[0][0]) return c[0][1];
    for (let i = 1; i < c.length; i++) {
      const [x0, y0] = c[i - 1], [x1, y1] = c[i];
      if (seconds <= x1) return y0 + ((y1 - y0) * (seconds - x0)) / (x1 - x0);
    }
    return c[c.length - 1][1];
  }

  /**
   * How far a voiceprint is above (or below) what it takes to be this voice. People remembered from earlier may sound
   * different in today's room, so they are compared with how they sounded then and with what was heard today.
   */
  margin(v, print, seconds) {
    const then = v.then && seconds >= this.t.minNew ? dot(print, v.then) - (v.today.seconds >= 3 ? this.t.settled : this.t.remembered) : -Infinity;
    const today = v.today.seconds ? dot(print, v.today.center) - this.needed(Math.min(seconds, v.today.seconds)) : -Infinity;
    return Math.max(then, today);
  }

  rank(print, exclude) {
    return [...this.voices].filter(([id]) => !exclude?.has(id))
      .map(([id, v]) => ({ id, heard: v.heard, score: Math.max(v.today.seconds ? dot(print, v.today.center) : -1, v.then ? dot(print, v.then) : -1) })).sort((a, b) => b.score - a.score);
  }

  /** The best match that is good enough, among people in the room and (unless it is full) people remembered. */
  match(print, seconds, exclude) {
    const all = this.rank(print, exclude);
    return [all.find((r) => r.heard), this.full ? null : all.find((r) => !r.heard)]
      .filter((r) => r && this.margin(this.voices.get(r.id), print, seconds) >= 0).sort((a, b) => b.score - a.score)[0];
  }

  /** People who have spoken in this transcript. Others are only remembered from earlier ones. */
  get present() { return [...this.voices].filter(([, v]) => v.heard).map(([id]) => id); }
  get full() { return !!this.max && this.present.length >= this.max; }
  /** Who to assume when there was too little sound to tell. */
  guess() { return this.last ?? this.present[0] ?? this.nextId; }

  learn(id, print, seconds) {
    if (!this.voices.has(id)) this.voices.set(id, { sum: new Float32Array(print.length), seconds: 0, today: { sum: new Float32Array(print.length), seconds: 0 } });
    const v = this.voices.get(id);
    this.add(v, print.map((x) => x * Math.min(seconds, 6)), seconds);
    v.heard = true;
  }
  add(v, sum, seconds) {
    for (const part of [v, v.today]) {
      part.sum = part.sum.map((x, i) => x + sum[i]); part.seconds = Math.max(0, part.seconds + seconds);
      part.center = unit(part.sum);
    }
    if (v.today.seconds < 0.1) v.today.seconds = 0;
  }

  /** exclude: voices already matched to someone else in the same breath. Returns a voice id. */
  assign(itemId, print, seconds, exclude) {
    const best = this.match(print, seconds, exclude), present = this.present;
    let voice, sure = true;
    if (best) voice = best.id;
    else if (!present.length || (!this.full && seconds >= this.t.minNew)) voice = this.nextId++;
    else {
      const near = (not) => this.rank(print, not).find((r) => r.heard)?.id;
      voice = near(exclude) ?? this.last ?? near(); sure = false;
    }
    const item = { id: itemId, voice, print, seconds, sure, learnt: 0 };
    if (sure && (seconds >= this.t.minLearn || !this.voices.has(voice))) { this.learn(voice, print, seconds); item.learnt = seconds; }
    this.items.push(item);
    if (this.items.length > this.t.remember) this.items.shift();
    this.last = voice;
    return voice;
  }

  /** Re-checks earlier decisions. Returns { merged: [[from, into]], moved: [[itemId, voice]] }. */
  refine() {
    const merged = [], moved = [];
    for (;;) {
      const ids = [...this.voices.keys()];
      let pick = null, forced = null;
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const a = this.voices.get(ids[i]), b = this.voices.get(ids[j]), both = a.heard && b.heard;
        if ((!a.heard && !b.heard) || (isPerson(ids[i]) && isPerson(ids[j]))) continue; // two people the user named stay two people
        if (!both && this.full) continue;
        const s = Math.max(b.today.seconds ? this.margin(a, b.today.center, b.today.seconds) : -Infinity, a.today.seconds ? this.margin(b, a.today.center, a.today.seconds) : -Infinity) - this.t.merge;
        const pair = isPerson(ids[j]) ? { s, into: ids[j], from: ids[i] } : { s, into: ids[i], from: ids[j] };
        if (!pick || s > pick.s) pick = pair;
        if (both && (!forced || s > forced.s)) forced = pair;
      }
      if (!pick || pick.s < 0) pick = this.max && this.present.length > this.max ? forced : null;
      if (!pick) break;
      this.merge(pick.from, pick.into);
      merged.push([pick.from, pick.into]);
    }
    for (const it of this.items) {
      if (it.sure || it.locked) continue;
      const best = this.match(it.print, it.seconds);
      if (!best) continue;
      if (best.id !== it.voice) { it.sure = true; it.voice = best.id; this.voices.get(best.id).heard = true; moved.push([it.id, best.id]); }
    }
    return { merged, moved };
  }

  merge(from, into) {
    if (from === into) return;
    const a = this.voices.get(from), b = this.voices.get(into);
    if (a && b) {
      const today = { sum: b.today.sum.map((x, i) => x + a.today.sum[i]), seconds: b.today.seconds + a.today.seconds };
      this.voices.set(into, { ...b, sum: b.sum.map((x, i) => x + a.sum[i]), seconds: b.seconds + a.seconds, heard: a.heard || b.heard, today: { ...today, center: unit(today.sum) } });
    } else if (a) this.voices.set(into, a);
    this.voices.delete(from);
    for (const it of this.items) if (it.voice === from) it.voice = into;
    if (this.last === from) this.last = into;
  }

  /** The user deleted this voice. If that person speaks again, they start over as a new voice. */
  forget(id) {
    this.voices.delete(id);
    this.items = this.items.filter((i) => i.voice !== id);
    if (this.last === id) this.last = this.items.at(-1)?.voice ?? null;
  }

  /** The user says "this line was actually X". Moves its voiceprint so future guesses improve. */
  correct(itemId, voice) {
    if (voice < OWN) this.nextId = Math.max(this.nextId, voice + 1);
    const it = this.items.find((i) => i.id === itemId);
    if (!it) return;
    this.unlearn(it);
    it.voice = voice; it.locked = it.sure = true;
    it.learnt = Math.max(it.seconds, this.t.minLearn);
    this.learn(voice, it.print, it.learnt);
  }
  unlearn(it) {
    const v = this.voices.get(it.voice);
    if (!v || !it.learnt) return;
    if (v.seconds - it.learnt < 0.1) this.voices.delete(it.voice);
    else this.add(v, it.print.map((x) => -x * Math.min(it.learnt, 6)), -it.learnt);
  }

  /** Adds a voice from earlier, unless it is already here. */
  know(id, { sum, seconds, heard = false }) {
    if (this.voices.has(id)) return;
    const v = { sum: Float32Array.from(sum), seconds, heard, today: { sum: new Float32Array(sum.length), seconds: 0 } };
    if (isPerson(id)) v.then = unit(v.sum); else { v.today = { sum: v.sum, seconds, center: unit(v.sum) }; }
    this.voices.set(id, v);
  }
  /** The user says two voices are one person. profiles: what is remembered of either, if it is not here. */
  join(from, into, profiles = []) {
    for (const [id, p] of profiles) this.know(id, p);
    this.merge(from, into);
    const v = this.voices.get(into);
    if (v) v.heard = true;
  }
  /** The user says `from` was not that remembered person: what was heard today becomes the separate voice `into`. */
  part(from, into, before) {
    const v = this.voices.get(from);
    if (v) {
      const sum = before ? v.sum.map((x, i) => x - before.sum[i]) : v.sum, seconds = v.seconds - (before?.seconds ?? 0);
      this.voices.delete(from);
      if (seconds > 0.1) this.know(into, { sum, seconds, heard: true });
    }
    for (const it of this.items) if (it.voice === from) it.voice = into;
    if (this.last === from) this.last = into;
  }

  save() { return { nextId: this.nextId, voices: [...this.voices].filter(([, v]) => v.heard).map(([id, v]) => [id, { sum: v.sum, seconds: v.seconds }]) }; }
  load(d) {
    this.nextId = d.nextId; this.items = []; this.voices = new Map();
    for (const [id, v] of d.voices) this.know(id, { heard: true, ...v });
  }
}
