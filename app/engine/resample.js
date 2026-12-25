// Streaming conversion from the phone's microphone rate (44.1 or 48 kHz) to the 16 kHz the models need.
const gcd = (a, b) => (b ? gcd(b, a % b) : a);

export class Resampler {
  constructor(from, to = 16000) {
    const g = gcd(from, to);
    this.up = to / g; this.down = from / g;
    const cutoff = Math.min(1, to / from) * 0.94, half = Math.ceil(16 / cutoff);
    this.half = half;
    // One windowed-sinc kernel per possible fractional position.
    this.kernels = Array.from({ length: this.up }, (_, p) => {
      const frac = p / this.up, k = new Float32Array(half * 2);
      let sum = 0;
      for (let i = 0; i < k.length; i++) {
        const x = i - half + 1 - frac, a = Math.PI * x * cutoff;
        const w = Math.abs(x) < half ? 0.5 + 0.5 * Math.cos((Math.PI * x) / half) : 0;
        k[i] = (x === 0 ? 1 : Math.sin(a) / a) * w; sum += k[i];
      }
      return k.map((v) => v / sum);
    });
    this.buf = new Float32Array(half); // silence before the first sample
    this.pos = half; this.phase = 0;
  }
  run(input) {
    const b = new Float32Array(this.buf.length + input.length);
    b.set(this.buf); b.set(input, this.buf.length);
    const out = [];
    while (this.pos + this.half < b.length) {
      const k = this.kernels[this.phase], s = this.pos - this.half + 1;
      let v = 0;
      for (let i = 0; i < k.length; i++) v += b[s + i] * k[i];
      out.push(v);
      this.phase += this.down;
      this.pos += Math.floor(this.phase / this.up); this.phase %= this.up;
    }
    const keep = Math.max(0, this.pos - this.half);
    this.buf = b.slice(keep); this.pos -= keep;
    return Float32Array.from(out);
  }
}
