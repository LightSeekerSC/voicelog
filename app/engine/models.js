// Thin wrappers around the four ONNX models. `ort` is injected so tests can run them outside a browser.
import { fbank } from './fbank.js';

export class Vad {
  constructor(ort, session) { this.ort = ort; this.s = session; this.reset(); }
  reset() {
    this.state = new this.ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);
    this.context = new Float32Array(64);
    this.sr = new this.ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  }
  /** One 512-sample frame (32 ms) -> probability that someone is speaking. */
  async run(frame) {
    const x = new Float32Array(576);
    x.set(this.context); x.set(frame, 64);
    this.context = frame.slice(-64);
    const r = await this.s.run({ input: new this.ort.Tensor('float32', x, [1, 576]), state: this.state, sr: this.sr });
    this.state = r.stateN;
    return r.output.data[0];
  }
}

export class Turns {
  constructor(ort, session) { this.ort = ort; this.s = session; }
  /** Which of up to 3 local voices is active in each ~17 ms frame. Bitmask per frame. */
  async run(samples) {
    const MASKS = [0, 1, 2, 4, 3, 5, 6];
    const { y } = await this.s.run({ x: new this.ort.Tensor('float32', samples, [1, 1, samples.length]) });
    const n = y.dims[1], out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let best = 0;
      for (let c = 1; c < 7; c++) if (y.data[i * 7 + c] > y.data[i * 7 + best]) best = c;
      out[i] = MASKS[best];
    }
    return { masks: out, hop: samples.length / n };
  }
}

export class Voiceprint {
  constructor(ort, session) { this.ort = ort; this.s = session; }
  /** Unit-length vector describing whose voice this is. */
  async run(samples) {
    const f = fbank(samples);
    if (f.frames < 20) return null;
    const input = new this.ort.Tensor('float32', f.data, [1, f.frames, f.bins]);
    const r = await this.s.run({ [this.s.inputNames[0]]: input });
    const e = Float32Array.from(r[this.s.outputNames[0]].data);
    let n = 0;
    for (const v of e) n += v * v;
    n = Math.sqrt(n) || 1;
    return e.map((v) => v / n);
  }
}

export class Recognizer {
  constructor(ort, { preprocess, encode, first, next }, tokensText) {
    Object.assign(this, { ort, preprocess, encode, first, next });
    this.tokens = [];
    for (const line of tokensText.split('\n')) {
      const tab = line.lastIndexOf('\t');
      if (tab > 0) this.tokens[+line.slice(tab + 1)] = line.slice(0, tab);
    }
  }
  async run(samples) {
    const { Tensor } = this.ort;
    if (samples.length < 4000) { const p = new Float32Array(4000); p.set(samples); samples = p; }
    const feats = Object.values(await this.preprocess.run({ args_0: new Tensor('float32', samples, [1, samples.length]) }))[0];
    const len = new Tensor('int32', Int32Array.from([feats.dims[1]]), [1]);
    const enc = Object.values(await this.encode.run({ args_0: feats, args_1: len }))[0];
    // The model rarely needs more than ~6 tokens per second; the cap stops runaway repetition.
    const limit = Math.ceil((samples.length / 16000) * 6.5) + 4;
    const ids = [];
    let token = 1, states = null;
    for (let step = 1; step <= limit; step++) {
      const feeds = {
        args_0: new Tensor('int32', Int32Array.from([token]), [1, 1]), args_1: enc,
        args_2: new Tensor('int32', Int32Array.from([step]), [1]),
      };
      if (states) states.forEach((s, i) => { feeds[`args_${i + 3}`] = s; });
      let logits;
      if (!states) {
        const r = await this.first.run(feeds);
        [logits, ...states] = this.first.outputNames.map((n) => r[n]);
      } else {
        // Half of the state describes the sound itself and never changes. Asking only for the rest avoids
        // copying megabytes for every word fragment, which matters a lot on a phone.
        const names = this.next.outputNames.filter((_, i) => i === 0 || (i - 1) % 4 < 2);
        const r = await this.next.run(feeds, names);
        logits = r[names[0]];
        names.slice(1).forEach((n) => { states[this.next.outputNames.indexOf(n) - 1] = r[n]; });
      }
      const d = logits.data;
      token = 0;
      for (let i = 1; i < d.length; i++) if (d[i] > d[token]) token = i;
      if (token === 2) break;
      ids.push(token);
      if (looping(ids)) break;
    }
    return this.decode(ids);
  }
  decode(ids) {
    const bytes = [], enc = new TextEncoder();
    for (const id of ids) {
      const t = this.tokens[id] ?? '';
      const hex = /^<0x([0-9A-F]{2})>$/.exec(t);
      if (hex) bytes.push(parseInt(hex[1], 16));
      else if (!/^<.*>$/.test(t)) bytes.push(...enc.encode(t.replaceAll('▁', ' ')));
    }
    return new TextDecoder().decode(Uint8Array.from(bytes)).trim();
  }
}

/** True when the same 1–6 token phrase has just been produced four times in a row. */
function looping(ids) {
  for (let n = 1; n <= 6; n++) {
    if (ids.length < n * 4) return false;
    let same = true;
    for (let i = 1; same && i <= n * 3; i++) same = ids[ids.length - i] === ids[ids.length - i - n];
    if (same) return true;
  }
  return false;
}
