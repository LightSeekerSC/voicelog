import test from 'node:test'; import assert from 'node:assert/strict';
import { Speakers, PERSON } from '../app/engine/speakers.js';
import { Pipeline } from '../app/engine/pipeline.js';
import { Resampler } from '../app/engine/resample.js';

// Synthetic voiceprints: a fixed direction per person plus noise.
let seed = 1; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 1073741823) - 1;
const person = () => Float32Array.from({ length: 256 }, rnd);
const say = (p, noise = 0.5) => { const v = p.map((x) => x + noise * rnd()); const n = Math.hypot(...v); return v.map((x) => x / n); };

test('recognises returning voices', () => {
  const s = new Speakers(), [a, b, c] = [person(), person(), person()];
  assert.deepEqual([a, b, a, c, b, a, c].map((p, i) => s.assign(i, say(p), 4)), [1, 2, 1, 3, 2, 1, 3]);
});
test('a very short clip never invents a new person', () => {
  const s = new Speakers(); s.assign(1, say(person()), 4);
  assert.equal(s.assign(2, say(person()), 0.6), 1);
});
test('respects the chosen number of people', () => {
  const s = new Speakers(); s.max = 2;
  for (let i = 0; i < 5; i++) s.assign(i, say(person()), 4);
  assert.equal(s.voices.size, 2);
});
test('lowering the limit joins the extra voices', () => {
  const s = new Speakers(); for (let i = 0; i < 4; i++) s.assign(i, say(person()), 4);
  s.max = 2; assert.equal(s.refine().merged.length, 2); assert.equal(s.voices.size, 2);
});
test('a correction teaches the right voice', () => {
  const s = new Speakers(), a = person(), b = person();
  s.assign(1, say(a), 4); s.assign(2, say(b), 0.8);
  s.correct(2, 2);
  assert.equal(s.assign(3, say(b), 4), 2); assert.equal(s.assign(4, say(a), 4), 1);
});
test('voices survive saving and resuming', () => {
  const s = new Speakers(), a = person(), b = person();
  s.assign(1, say(a), 4); s.assign(2, say(b), 4);
  const r = new Speakers(); r.load(structuredClone(s.save()));
  assert.equal(r.assign(3, say(b), 4), 2); assert.equal(r.assign(4, say(person()), 4), 3);
});
test('a deleted voice is forgotten, and its number is not reused', () => {
  const s = new Speakers(), a = person(), b = person();
  s.assign(1, say(a), 4); s.assign(2, say(b), 4); s.forget(2);
  assert.equal(s.last, 1); assert.equal(s.assign(3, say(a), 4), 1); assert.equal(s.assign(4, say(b), 4), 3);
  s.forget(1); s.forget(3); assert.equal(s.last, null); assert.equal(s.assign(5, say(a), 4), 4);
});
const ANA = PERSON + 1, BO = PERSON + 2;
const near = (x, y) => assert.ok(x.every((v, i) => Math.abs(v - y[i]) < 1e-3));
/** An earlier transcript in which each of these people was named. */
const remembered = (...people) => { const s = new Speakers(); people.forEach((p, i) => { for (let k = 0; k < 4; k++) s.learn(PERSON + 1 + i, say(p), 5); }); return s.save().voices; };
const next = (known) => { const s = new Speakers(); for (const [id, v] of known) s.know(id, v); return s; };

test('a named person is recognised in the next transcript, a stranger is not', () => {
  const a = person(), b = person(), s = next(remembered(a, b));
  assert.equal(s.assign(1, say(person()), 4), 1); assert.equal(s.assign(2, say(b), 4), BO);
  assert.deepEqual(s.save().voices.map(([id]) => id), [BO, 1]);
});
test('a stranger in the same room, who always sounds a little alike, is not taken for a named person', () => {
  const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
  const a = unit(person()), o = person(), d = o.reduce((n, x, i) => n + x * a[i], 0), other = unit(o.map((x, i) => x - d * a[i]));
  const stranger = a.map((x, i) => 0.47 * x + Math.sqrt(1 - 0.47 ** 2) * other[i]);
  for (const first of [a, stranger]) {
    const s = next([[ANA, { sum: a.map((x) => x * 20), seconds: 20 }]]);
    s.assign(1, first, 8); s.refine();
    assert.equal(s.assign(2, stranger, 8), 1); assert.equal(s.assign(3, a, 8), ANA); assert.deepEqual(s.refine().merged, []);
  }
});
test('too little sound never brings in someone remembered', () => {
  const a = person(), s = next(remembered(a));
  assert.equal(s.assign(1, say(a), 0.8), 1);
  s.assign(2, say(a), 4); s.refine(); assert.equal(s.items[1].voice, ANA);
});
test('remembered people do not count towards the chosen number of people', () => {
  const s = next(remembered(person(), person(), person())); s.max = 2;
  const c = person(), d = person();
  assert.deepEqual([c, d, person()].map((p, i) => s.assign(i, say(p), 4)).slice(0, 2), [1, 2]);
  assert.deepEqual(s.refine().merged, []); assert.equal(s.present.length, 2);
});
test('two named people are never joined automatically', () => {
  const a = person(), s = next(remembered(a, a.map((x) => x + 0.05 * rnd())));
  s.voices.forEach((v) => { v.heard = true; }); assert.deepEqual(s.refine().merged, []);
});
test('an unnamed voice joins the person it turns out to be, never the other way round', () => {
  const a = person(), s = new Speakers(); s.assign(1, say(a), 4);
  for (const [id, v] of remembered(a)) s.know(id, v);
  assert.deepEqual(s.refine().merged, [[1, ANA]]);
});
test('a wrong match is undone exactly', () => {
  const a = person(), [[, old]] = remembered(a), s = next([[ANA, old]]);
  s.assign(1, say(a), 4); s.assign(2, say(a), 4); s.part(ANA, 5e5 + 1, old);
  const v = s.voices.get(5e5 + 1); assert.ok(Math.abs(v.seconds - 8) < 1e-6); assert.equal(s.items[0].voice, 5e5 + 1);
  near(v.today.center, (() => { const t = new Speakers(); for (const i of s.items) t.learn(1, i.print, 4); return t.voices.get(1).today.center; })());
  assert.equal(old.seconds, 20);
});
test('correcting a line keeps what is remembered of someone', () => {
  const a = person(), b = person(), s = next(remembered(a)), start = s.voices.get(ANA).sum.slice();
  s.assign(1, say(a), 4); s.correct(1, 5e5 + 1);
  near(s.voices.get(ANA).sum, start); assert.equal(s.assign(2, say(b), 4), 1);
});
for (const rate of [44100, 48000, 16000]) test(`resampling ${rate} Hz keeps pitch, removes what 16 kHz cannot hold`, () => {
  const tone = (hz) => { const r = new Resampler(rate), out = []; const x = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
    for (let i = 0; i < x.length; i += 2048) out.push(...r.run(x.slice(i, i + 2048))); return out; };
  const y = tone(1000); assert.ok(Math.abs(y.length - 16000) < 40);
  for (let i = 1000; i < 15000; i++) assert.ok(Math.abs(y[i] - Math.sin((2 * Math.PI * 1000 * i) / 16000)) < 0.02);
  if (rate > 16000) assert.ok(Math.max(...tone(11000).slice(1000, 15000)) < 0.02);
});

test('unfinished sentences are recognised only when someone can see the words, and less often as they grow', async () => {
  const count = async (mode) => {
    let runs = 0; const seen = [];
    const p = new Pipeline({ vad: { run: async () => 1 }, turns: { run: async () => ({ masks: new Uint8Array(100).fill(1), hop: 1600 }) }, voiceprint: { run: async () => null },
      recognizer: { run: async () => { runs++; return 'words'; } }, speakers: new Speakers(), emit: (e) => e.type === 'preview' && seen.push(e.sign ? 'sign' : e.text) });
    p.previews = mode;
    for (let i = 0; i < 90; i++) await p.feed(new Float32Array(1600).fill(0.1)); // nine seconds without a pause
    return { runs, seen };
  };
  const words = await count('words');
  assert.ok(words.runs >= 3 && words.runs <= 5, `${words.runs} previews`);
  assert.deepEqual(await count('sign'), { runs: 0, seen: ['sign'] });
  assert.deepEqual(await count('off'), { runs: 0, seen: [] });
});
