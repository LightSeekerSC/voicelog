// Kaldi-compatible 80-bin log-mel filterbank, the input format speaker-embedding models expect.
const RATE = 16000, FRAME = 400, SHIFT = 160, NFFT = 512, BINS = 80;

const window_ = Float64Array.from({ length: FRAME }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));
const mel = (f) => 1127 * Math.log(1 + f / 700);

const filters = (() => {
  const lo = mel(20), hi = mel(RATE / 2), step = (hi - lo) / (BINS + 1);
  return Array.from({ length: BINS }, (_, b) => {
    const left = lo + b * step, center = left + step, right = center + step;
    let first = -1; const w = [];
    for (let k = 0; k < NFFT / 2; k++) {
      const m = mel((k * RATE) / NFFT);
      if (m > left && m < right) {
        if (first < 0) first = k;
        w.push(m <= center ? (m - left) / step : (right - m) / step);
      }
    }
    return { first, w: Float64Array.from(w) };
  });
})();

const cos = Float64Array.from({ length: NFFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / NFFT));
const sin = Float64Array.from({ length: NFFT / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / NFFT));
const rev = Uint16Array.from({ length: NFFT }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b);
  return r;
});

export function fft(re, im) {
  for (let i = 0; i < NFFT; i++) {
    const j = rev[i];
    if (j > i) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  im.fill(0);
  for (let size = 2; size <= NFFT; size *= 2) {
    const half = size / 2, stride = NFFT / size;
    for (let s = 0; s < NFFT; s += size) {
      for (let k = 0; k < half; k++) {
        const a = s + k, b = a + half, c = cos[k * stride], d = sin[k * stride];
        const tr = re[b] * c - im[b] * d, ti = re[b] * d + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

/** samples: Float32Array at 16 kHz in [-1, 1]. Returns mean-normalised features. */
export function fbank(samples) {
  const frames = Math.max(0, 1 + Math.floor((samples.length - FRAME) / SHIFT));
  const out = new Float32Array(frames * BINS);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
  for (let f = 0; f < frames; f++) {
    const at = f * SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME; i++) mean += samples[at + i];
    mean /= FRAME;
    re.fill(0);
    for (let i = 0; i < FRAME; i++) re[i] = (samples[at + i] - mean) * 32768;
    for (let i = FRAME - 1; i > 0; i--) re[i] = (re[i] - 0.97 * re[i - 1]) * window_[i];
    re[0] = re[0] * 0.03 * window_[0];
    fft(re, im);
    for (let b = 0; b < BINS; b++) {
      const { first, w } = filters[b];
      let e = 0;
      for (let k = 0; k < w.length; k++) e += w[k] * (re[first + k] ** 2 + im[first + k] ** 2);
      out[f * BINS + b] = Math.log(Math.max(e, 1.1920929e-7));
    }
  }
  for (let b = 0; b < BINS; b++) {
    let m = 0;
    for (let f = 0; f < frames; f++) m += out[f * BINS + b];
    m /= frames || 1;
    for (let f = 0; f < frames; f++) out[f * BINS + b] -= m;
  }
  return { data: out, frames, bins: BINS };
}
