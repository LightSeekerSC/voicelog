// Runs on the audio thread. Sends microphone sound straight to the engine worker, bypassing the page,
// so scrolling or typing never drops audio.
registerProcessor('mic', class extends AudioWorkletProcessor {
  constructor() {
    super();
    // About eight parcels a second: each one wakes the engine, so more would cost battery.
    this.size = Math.round(sampleRate / 8); this.buf = new Float32Array(this.size); this.n = 0; this.live = true;
    this.peak = 0; this.count = 0; this.zeros = 0;
    this.port.onmessage = ({ data }) => { if (data.to) this.to = data.to; if (data.stop) { this.live = false; if (this.n) this.to?.postMessage(this.buf.slice(0, this.n)); this.n = 0; } };
  }
  process([input]) {
    const x = input[0];
    if (x && this.to) {
      for (let i = 0; i < x.length; i++) {
        const a = Math.abs(x[i]);
        if (a > this.peak) this.peak = a;
        this.buf[this.n++] = x[i];
        if (this.n === this.buf.length) {
          const full = this.buf;
          this.to.postMessage(full, [full.buffer]);
          this.buf = new Float32Array(this.size); this.n = 0;
        }
      }
      // Health report goes to the page from here, not from the engine: a busy engine must never look like a dead microphone.
      this.count += x.length;
      if (this.count >= sampleRate / 5) {
        this.zeros = this.peak ? 0 : this.zeros + this.count;
        this.port.postMessage({ peak: this.peak, dead: (1000 * this.zeros) / sampleRate });
        this.peak = this.count = 0;
      }
    }
    return this.live;
  }
});
