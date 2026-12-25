import test from 'node:test'; import assert from 'node:assert/strict';
import { Speakers } from '../app/engine/speakers.js';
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
for (const rate of [44100, 48000, 16000]) test(`resampling ${rate} Hz keeps pitch, removes what 16 kHz cannot hold`, () => {
  const tone = (hz) => { const r = new Resampler(rate), out = []; const x = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
    for (let i = 0; i < x.length; i += 2048) out.push(...r.run(x.slice(i, i + 2048))); return out; };
  const y = tone(1000); assert.ok(Math.abs(y.length - 16000) < 40);
  for (let i = 1000; i < 15000; i++) assert.ok(Math.abs(y[i] - Math.sin((2 * Math.PI * 1000 * i) / 16000)) < 0.02);
  if (rate > 16000) assert.ok(Math.max(...tone(11000).slice(1000, 15000)) < 0.02);
});
