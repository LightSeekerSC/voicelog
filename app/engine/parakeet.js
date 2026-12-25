// NVIDIA Parakeet TDT 110M: one pass over the sound, then a tiny network reads the words off it.
import { fft } from './fbank.js';

const BINS = 80, NFFT = 512, FRAME = 400, SHIFT = 160, BLANK = 1024;
const window_ = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));

// Slaney-style mel filters, area-normalised, 0–8000 Hz: what this model was trained with.
const filters = (() => {
  const toHz = (m) => (m < 15 ? (m * 200) / 3 : 1000 * Math.exp((m - 15) * (Math.log(6.4) / 27)));
  const top = 15 + Math.log(8) / (Math.log(6.4) / 27);
  const edge = Array.from({ length: BINS + 2 }, (_, i) => toHz((top * i) / (BINS + 1)));
  return Array.from({ length: BINS }, (_, b) => {
    const [l, c, r] = edge.slice(b, b + 3), w = []; let first = -1;
    for (let k = 0; k <= NFFT / 2; k++) {
      const f = (k * 16000) / NFFT, v = Math.min((f - l) / (c - l), (r - f) / (r - c));
      if (v > 0) { if (first < 0) first = k; w.push((v * 2) / (r - l)); }
    }
    return { first: Math.max(first, 0), w };
  });
})();

/** Log-mel features laid out [bins, frames], each bin normalised over the clip. */
export function features(x) {
  const T = Math.floor(x.length / SHIFT) + 1, out = new Float32Array(BINS * T);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
  for (let t = 0; t < T; t++) {
    const at = t * SHIFT - FRAME / 2;
    re.fill(0);
    for (let i = 0; i < FRAME; i++) {
      const n = at + i;
      if (n >= 0 && n < x.length) re[i] = (x[n] - (n ? 0.97 * x[n - 1] : 0)) * window_[i];
    }
    fft(re, im);
    for (let b = 0; b < BINS; b++) {
      const { first, w } = filters[b]; let e = 0;
      for (let k = 0; k < w.length; k++) e += w[k] * (re[first + k] ** 2 + im[first + k] ** 2);
      out[b * T + t] = Math.log(e + 2 ** -24);
    }
  }
  for (let b = 0; b < BINS; b++) {
    const row = out.subarray(b * T, b * T + T);
    let m = 0, v = 0;
    for (const a of row) m += a;
    m /= T;
    for (const a of row) v += (a - m) ** 2;
    const s = Math.sqrt(v / Math.max(1, T - 1)) + 1e-5;
    for (let i = 0; i < T; i++) row[i] = (row[i] - m) / s;
  }
  return { data: out, T };
}

export class Parakeet {
  constructor(ort, { encoder, decoder, joiner }, tokensText) {
    Object.assign(this, { ort, encoder, decoder, joiner });
    this.tokens = [];
    for (const line of tokensText.split('\n')) {
      const cut = line.lastIndexOf(' ');
      if (cut > 0) this.tokens[+line.slice(cut + 1)] = line.slice(0, cut);
    }
  }

  async predict(token, h, c) {
    const { Tensor } = this.ort, [a, b, x, y] = this.decoder.inputNames, o = this.decoder.outputNames;
    const r = await this.decoder.run({
      [a]: new Tensor('int32', Int32Array.from([token]), [1, 1]), [b]: new Tensor('int32', Int32Array.from([1]), [1]), [x]: h, [y]: c,
    });
    return { out: r[o[0]], h: r[o[2]], c: r[o[3]] };
  }

  async run(samples) {
    const { Tensor } = this.ort;
    // A little silence after the last word keeps it from being swallowed.
    const x = new Float32Array(Math.max(samples.length + 4800, 12800));
    x.set(samples);
    const { data, T } = features(x);
    const e = await this.encoder.run({ audio_signal: new Tensor('float32', data, [1, BINS, T]), length: new Tensor('int64', BigInt64Array.from([BigInt(T)]), [1]) });
    const enc = e.outputs.data, [, D, frames] = e.outputs.dims;
    const zero = () => new Tensor('float32', new Float32Array(640), [1, 1, 640]);
    let p = await this.predict(BLANK, zero(), zero());
    const [en, de] = this.joiner.inputNames, ids = [];
    for (let t = 0, stuck = 0; t < frames;) {
      const f = new Float32Array(D);
      for (let d = 0; d < D; d++) f[d] = enc[d * frames + t];
      const l = (await this.joiner.run({ [en]: new Tensor('float32', f, [1, D, 1]), [de]: p.out })).outputs.data;
      let best = 0, skip = 0;
      for (let i = 1; i <= BLANK; i++) if (l[i] > l[best]) best = i;
      for (let i = 1; i < l.length - BLANK - 1; i++) if (l[BLANK + 1 + i] > l[BLANK + 1 + skip]) skip = i;
      if (best !== BLANK) { ids.push(best); p = await this.predict(best, p.h, p.c); }
      if (!skip && (best === BLANK || ++stuck > 8)) skip = 1;
      if (skip) stuck = 0;
      t += skip;
    }
    return ids.map((i) => this.tokens[i]).filter((s) => s && s !== '<unk>').join('').replaceAll('▁', ' ').trim();
  }
}
