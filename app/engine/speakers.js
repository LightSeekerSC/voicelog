// Decides "which person is this?" as voiceprints arrive, and corrects earlier guesses as it learns more.
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = (v) => { const n = Math.sqrt(dot(v, v)) || 1; return v.map((x) => x / n); };

export const TUNING = {
  // Similarity needed to call it a known voice, by seconds heard. Short clips give blurry voiceprints.
  same: [[1, 0.32], [2, 0.42], [4, 0.54], [6, 0.58]],
  merge: 0.05,      // extra similarity needed before two known voices are joined into one
  minNew: 1.6,      // seconds of speech needed before we believe in a new person
  minLearn: 1.0,    // shorter clips are labelled but do not reshape a voice's profile
  remember: 600,    // recent utterances kept for correction, so memory stays flat all day
};

export class Speakers {
  constructor(options = {}) {
    this.t = { ...TUNING, ...options };
    this.max = 0;                 // 0 = work it out automatically
    this.voices = new Map();      // id -> { sum, seconds, center }
    this.items = [];              // { id, voice, print, seconds, sure }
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

  /** Is this score good enough, given how little we may have heard of either side? */
  matches(best, seconds) {
    return !!best && best.score >= this.needed(Math.min(seconds, this.voices.get(best.id).seconds));
  }

  rank(print, exclude) {
    return [...this.voices].filter(([id]) => !exclude?.has(id))
      .map(([id, v]) => ({ id, score: dot(print, v.center) })).sort((a, b) => b.score - a.score);
  }

  learn(id, print, seconds) {
    const v = this.voices.get(id) ?? { sum: new Float32Array(print.length), seconds: 0 };
    const w = Math.min(seconds, 6);
    for (let i = 0; i < print.length; i++) v.sum[i] += print[i] * w;
    v.seconds += seconds; v.center = unit(v.sum);
    this.voices.set(id, v);
  }

  /** exclude: voices already matched to someone else in the same breath. Returns a voice id. */
  assign(itemId, print, seconds, exclude) {
    const [best] = this.rank(print, exclude);
    const full = this.max && this.voices.size >= this.max;
    let voice, sure = true;
    if (this.matches(best, seconds)) voice = best.id;
    else if (!this.voices.size || (!full && seconds >= this.t.minNew)) voice = this.nextId++;
    else { voice = best?.id ?? this.last ?? this.rank(print)[0].id; sure = false; }
    if (sure && (seconds >= this.t.minLearn || !this.voices.has(voice))) this.learn(voice, print, seconds);
    this.items.push({ id: itemId, voice, print, seconds, sure });
    if (this.items.length > this.t.remember) this.items.shift();
    this.last = voice;
    return voice;
  }

  /** Re-checks earlier decisions. Returns { merged: [[from, into]], moved: [[itemId, voice]] }. */
  refine() {
    const merged = [], moved = [];
    for (;;) {
      const ids = [...this.voices.keys()];
      let pick = null;
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const a = this.voices.get(ids[i]), b = this.voices.get(ids[j]);
        const s = dot(a.center, b.center) - this.needed(Math.min(a.seconds, b.seconds)) - this.t.merge;
        if (!pick || s > pick.s) pick = { s, into: ids[i], from: ids[j] };
      }
      const over = this.max && this.voices.size > this.max;
      if (!pick || (pick.s < 0 && !over)) break;
      this.merge(pick.from, pick.into);
      merged.push([pick.from, pick.into]);
    }
    for (const it of this.items) {
      if (it.sure || it.locked) continue;
      const [best] = this.rank(it.print);
      if (best && best.id !== it.voice && this.matches(best, it.seconds)) { it.voice = best.id; it.sure = true; moved.push([it.id, best.id]); }
    }
    return { merged, moved };
  }

  merge(from, into) {
    const a = this.voices.get(from), b = this.voices.get(into);
    if (a && b && a !== b) {
      for (let i = 0; i < b.sum.length; i++) b.sum[i] += a.sum[i];
      b.seconds += a.seconds; b.center = unit(b.sum);
    } else if (a && !b) this.voices.set(into, a);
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
    const it = this.items.find((i) => i.id === itemId);
    this.nextId = Math.max(this.nextId, voice + 1);
    if (!it) return;
    const old = this.voices.get(it.voice);
    it.voice = voice; it.locked = it.sure = true;
    if (old) this.rebuild(old);
    this.learn(voice, it.print, Math.max(it.seconds, this.t.minLearn));
  }
  rebuild(target) {
    for (const [id, v] of this.voices) {
      if (v !== target) continue;
      const mine = this.items.filter((i) => i.voice === id && i.sure);
      if (!mine.length) { this.voices.delete(id); return; }
      this.voices.delete(id);
      for (const i of mine) this.learn(id, i.print, i.seconds);
    }
  }

  save() { return { nextId: this.nextId, voices: [...this.voices].map(([id, v]) => [id, { sum: v.sum, seconds: v.seconds }]) }; }
  load(d) {
    this.nextId = d.nextId; this.items = [];
    this.voices = new Map(d.voices.map(([id, v]) => [id, { ...v, center: unit(v.sum) }]));
  }
}
