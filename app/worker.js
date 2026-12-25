// The engine: loads the models once, then turns microphone audio into labelled lines. Nothing leaves the device.
import * as ort from './vendor/ort.wasm.min.mjs';
import { Vad, Turns, Voiceprint, Recognizer } from './engine/models.js';
import { Parakeet } from './engine/parakeet.js';
import { Speakers } from './engine/speakers.js';
import { Pipeline } from './engine/pipeline.js';
import { Resampler } from './engine/resample.js';

const STORE = 'voicelog-models';
const base = new URL('./models/', self.location.href);
let models, pipe, speakers, port, max = 0, epoch = 0, previews = 'words';
let toldAt = 0;

const say = (type, data = {}) => self.postMessage({ type, ...data });

async function manifest() {
  const cache = await caches.open(STORE), url = new URL('models.json', base).href;
  try {
    const r = await fetch(url, { cache: 'no-cache' });
    if (r.ok) { await cache.put(url, r.clone()); return r.json(); }
  } catch { /* offline: use the saved copy */ }
  const saved = await cache.match(url);
  if (!saved) throw new Error('The speech engine list could not be loaded. Check your connection and try again.');
  return saved.json();
}
const keyFor = (f) => new URL(`${f.name}?${f.sha256.slice(0, 12)}`, base).href;

let engine = 'best'; // or 'light': smaller in memory, much less accurate
async function missing(kind = engine) {
  const m = await manifest(), cache = await caches.open(STORE);
  if (!m.files.some((f) => f.set === 'best')) kind = engine = 'light'; // offline with an old list
  const files = m.files.filter((f) => !f.set || f.set === kind), need = [];
  for (const f of files) if (!(await cache.match(keyFor(f)))) need.push(f);
  return { files, need };
}

async function download() {
  const { need } = await missing(), cache = await caches.open(STORE);
  const cost = (f) => f.packed ?? f.bytes;
  const total = need.reduce((n, f) => n + cost(f), 0);
  let have = 0;
  for (const f of need) {
    for (let attempt = 1; ; attempt++) {
      let got = 0;
      try {
        const parts = [];
        for (const piece of f.parts) {
          const r = await fetch(new URL(piece, base));
          if (!r.ok) throw new Error(`${piece}: server answered ${r.status}`);
          const reader = r.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value); got += value.length;
            say('progress', { done: have + got, total });
          }
        }
        if (got !== cost(f)) throw new Error(`${f.name} arrived incomplete`);
        let file = new Blob(parts);
        if (f.packed) file = await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
        if (file.size !== f.bytes) throw new Error(`${f.name} could not be unpacked`);
        await cache.put(keyFor(f), new Response(file));
        break;
      } catch (e) {
        if (attempt === 4 || e.name === 'QuotaExceededError') throw e;
        await new Promise((ok) => setTimeout(ok, attempt * 1500));
      }
    }
    have += cost(f);
  }
}

/** Once the engine runs, drop files it does not use: an older version, or the other engine. */
async function tidyUp() {
  const { files } = await missing(), cache = await caches.open(STORE);
  const keep = new Set([...files.map(keyFor), new URL('models.json', base).href]);
  for (const k of await cache.keys()) if (!keep.has(k.url)) await cache.delete(k);
}

// One thread is enough for most phones and by far the easiest on the battery: a second one keeps spinning between two jobs,
// even in silence, which more than doubled the work measured. It is only for phones that cannot keep up without it.
const most = self.crossOriginIsolated ? Math.min(2, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1;
let threads = 1, tried = false;
/** Can this device write down speech clearly faster than people talk? */
async function fastEnough() {
  const sound = Float32Array.from({ length: 4 * 16000 }, (_, i) => 0.2 * Math.sin(i * 0.06) * Math.sin(i * 0.0007));
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = performance.now();
    await models.recognizer.run(sound); await models.voiceprint.run(sound);
    if (performance.now() - t < 2200) return true;
  }
  return false;
}

async function load() {
  const { files } = await missing(), cache = await caches.open(STORE);
  const file = async (name) => (await cache.match(keyFor(files.find((f) => f.name === name))));
  ort.env.wasm.wasmPaths = new URL('./vendor/', self.location.href).href;
  ort.env.wasm.numThreads = threads;
  const bytes = async (name) => new Uint8Array(await (await file(name)).arrayBuffer());
  const text = async (name) => (await file(name)).text();
  const open = async (name, extra) => ort.InferenceSession.create(await bytes(name), {
    executionProviders: ['wasm'], graphOptimizationLevel: 'all', ...extra,
  });
  // One at a time and the largest first, so a phone never holds more in memory than it must.
  let recognizer;
  if (engine === 'best') {
    const encoder = await open('best-encoder.onnx', {
      externalData: [{ path: 'encoder.weights', data: await bytes('best-weights.data') }], extra: { session: { disable_prepacking: '1' } },
    });
    recognizer = new Parakeet(ort, { encoder, decoder: await open('best-decoder.onnx'), joiner: await open('best-joiner.onnx') }, await text('best-tokens.txt'));
  } else {
    const preprocess = await open('speech-preprocess.onnx'), encode = await open('speech-encode.onnx');
    const first = await open('speech-first.onnx'), next = await open('speech-next.onnx');
    recognizer = new Recognizer(ort, { preprocess, encode, first, next }, await text('speech-tokens.txt'));
  }
  const activity = await open('activity.onnx'), turns = await open('turns.onnx'), voice = await open('voiceprint.onnx');
  await recognizer.run(new Float32Array(16000)); // a warm-up also proves that it really runs here
  models = {
    vad: new Vad(ort, activity), turns: new Turns(ort, turns), voiceprint: new Voiceprint(ort, voice), recognizer,
  };
}

function begin({ voices, nextItem }) {
  pipe?.abandon();
  speakers = new Speakers();
  speakers.max = max;
  if (voices) speakers.load(voices);
  models.vad.reset();
  pipe = new Pipeline({
    ...models, speakers,
    emit: (e) => {
      if (e.type !== 'lines') return say(e.type, e);
      const lines = e.lines.map(({ start, end, ...l }) => ({ ...l, at: Math.round(epoch + start * 1000), until: Math.round(epoch + end * 1000) }));
      say('lines', { lines, voices: speakers.save(), behind: pipe.behind - (pipe.writing ? (pipe.writing.audio.length - pipe.writing.lead) / 16000 : 0) });
    },
  });
  pipe.nextItem = nextItem; pipe.previews = previews;
}

function listen(newPort, rate) {
  port?.close();
  port = newPort;
  const convert = new Resampler(rate);
  // Wall-clock time of sample zero, re-anchored whenever the microphone restarts.
  epoch = Date.now() - (pipe.clock / 16000) * 1000;
  port.onmessage = ({ data }) => {
    if (Date.now() - toldAt > 1000) { toldAt = Date.now(); say('behind', { seconds: pipe.behind }); }
    // If a slow phone falls far behind, skip live previews and spend everything on finished lines.
    pipe.noPreview = pipe.behind > 3;
    if (pipe.behind > 12 && threads < most && !tried) { tried = true; say('slow', { later: true }); }
    pipe.feed(convert.run(data)).catch(fail);
  };
}

const fail = (e) => { console.error(e); say('error', { message: String(e?.message || e) }); };

const actions = {
  async check({ engine: e }) {
    engine = e;
    const { files, need } = await missing(), sum = (l) => l.reduce((n, f) => n + (f.packed ?? f.bytes), 0);
    const old = engine === 'best' && need.length ? !(await missing('light')).need.length : false;
    say('checked', { total: sum(files), left: sum(need), old });
  },
  async prepare({ engine: e, threads: n }) {
    engine = e; threads = Math.min(most, n || 1);
    await download();
    say('loading');
    try { if (!models) await load(); } catch (err) { if (engine !== 'best') throw err; console.error(err); return say('unfit'); }
    if (!n && most > 1 && !(await fastEnough())) return say('slow');
    say('ready', { threads: ort.env.wasm.numThreads, engine });
    tidyUp().catch(() => {});
  },
  begin, mic: ({ port: p, rate }) => listen(p, rate),
  async stop() {
    const mine = pipe;
    await new Promise((ok) => setTimeout(ok, 150)); // let the last sound arrive
    port?.close(); port = null;
    await mine?.flush();
    if (!mine?.skipped) say('stopped', { voices: speakers?.save() });
  },
  previews({ mode }) { previews = mode; if (pipe) pipe.previews = mode; },
  skip: () => pipe?.skip(),
  max: ({ value }) => {
    max = value;
    if (!speakers) return;
    speakers.max = max;
    const change = speakers.refine();
    if (change.merged.length || change.moved.length) say('relabel', change);
  },
  correct({ item, voice, profile }) { if (profile) speakers?.know(voice, profile); speakers?.correct(item, voice); },
  join: ({ from, into, profiles }) => speakers?.join(from, into, profiles),
  part: ({ from, into, before }) => speakers?.part(from, into, before),
  forget: ({ id }) => speakers?.forget(id),
};
self.onmessage = async ({ data }) => { try { await actions[data.type](data); } catch (e) { fail(e); } };
