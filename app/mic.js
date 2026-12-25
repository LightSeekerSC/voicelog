// Owns the microphone and the screen, and keeps both alive until told to stop.
export class Mic {
  constructor({ onPort, onState, onLevel }) {
    Object.assign(this, { onPort, onState, onLevel });
    this.wanted = false; this.heardAt = 0; this.tries = 0;
    document.addEventListener('visibilitychange', () => {
      if (!this.wanted || document.hidden) return;
      this.stayAwake();
      if (this.ctx?.state !== 'running' || Date.now() - this.heardAt > 2500) this.restart('interrupted');
    });
  }

  async start() {
    this.wanted = true; this.tries = 0;
    this.stayAwake();
    // Created inside the tap, because iPhones refuse to start audio otherwise.
    this.newContext();
    try { await this.open(); } catch (e) { await this.stop(); throw e; }
    let tick = Date.now();
    this.watch = setInterval(() => {
      // If the page itself was frozen, its old readings say nothing about the microphone.
      if (Date.now() - tick > 2500) this.heardAt = Date.now();
      tick = Date.now();
      if (!this.busy && Date.now() - this.heardAt > 4000) this.restart('interrupted');
    }, 1000);
  }

  newContext() {
    this.ctx?.close().catch(() => {});
    this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    this.ctx.resume().catch(() => {});
    this.ready = this.ctx.audioWorklet.addModule(new URL('mic-worklet.js', document.baseURI));
  }

  async open() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
    if (!this.wanted) return this.release();
    const ctx = this.ctx;
    await this.ready;
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((ok) => setTimeout(ok, 1500))]);
    this.source = ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(ctx, 'mic', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const { port1, port2 } = new MessageChannel();
    this.node.port.onmessage = ({ data }) => { this.onLevel(data.peak); this.heard(data.dead); };
    this.node.port.postMessage({ to: port1 }, [port1]);
    this.source.connect(this.node);
    // Connected (silently) so every browser keeps pulling audio through the graph.
    this.node.connect(ctx.destination);
    this.stream.getAudioTracks()[0].onended = () => this.restart('interrupted');
    this.heardAt = Date.now();
    this.onPort(port2, ctx.sampleRate);
  }

  /** Called five times a second by the audio thread. `dead` = ms of pure digital silence, which can mean the system cut us off. */
  heard(dead) {
    // Some headsets send pure zeros between words, so silence alone only counts after a long time,
    // unless the system also says the microphone is muted or gone.
    const track = this.stream?.getAudioTracks()[0], muted = !track || track.muted || track.readyState === 'ended';
    if (dead > (muted ? 3000 : 45000)) { this.restart('interrupted'); return; }
    this.heardAt = Date.now();
    if (!muted && this.state !== 'on') { this.tries = 0; this.setState('on'); }
  }
  setState(s) { if (this.state !== s) { this.state = s; this.onState(s); } }

  async restart(why) {
    if (!this.wanted || this.busy) return;
    this.busy = true;
    this.setState(why);
    try {
      this.release(); this.newContext(); await this.open();
    } catch (e) { console.warn('microphone not back yet', e); }
    // Calls and other apps can hold the microphone for a long time: keep trying, a little slower each time.
    setTimeout(() => { this.busy = false; }, Math.min(10000, 1000 * 1.5 ** this.tries++));
  }

  release() {
    if (this.node) { this.node.port.onmessage = null; this.node.port.postMessage({ stop: true }); }
    this.source?.disconnect(); this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    this.stream = this.source = this.node = null;
  }

  async stop() {
    this.wanted = false; this.state = null;
    clearInterval(this.watch);
    this.release();
    const ctx = this.ctx; this.ctx = null;
    setTimeout(() => ctx?.close().catch(() => {}), 100); // after the last sound has been handed over
    this.lock?.release().catch(() => {}); this.lock = null;
  }

  async stayAwake() {
    if (this.lock && !this.lock.released) return;
    try { this.lock = await navigator.wakeLock.request('screen'); this.awake = true; } catch { this.awake = false; }
    if (!this.wanted) { this.lock?.release().catch(() => {}); this.lock = null; }
  }
}
