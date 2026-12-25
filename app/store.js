// Every line is written to the phone's own database the moment it is recognised.
const wrap = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
let opening;
const open = () => opening ??= new Promise((ok, no) => {
  const r = indexedDB.open('voicelog', 2);
  r.onupgradeneeded = ({ oldVersion }) => {
    if (oldVersion < 1) {
      r.result.createObjectStore('sessions', { keyPath: 'id' });
      r.result.createObjectStore('lines', { keyPath: ['session', 'id'] });
    }
    r.result.createObjectStore('people', { keyPath: 'id' }); // voices the user has named
  };
  r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); }; r.onerror = () => no(r.error);
});
async function tx(names, mode, work) {
  const t = (await open()).transaction(names, mode);
  const finished = new Promise((ok, no) => { t.oncomplete = ok; t.onerror = t.onabort = () => no(t.error); });
  const result = await work(...[].concat(names).map((n) => t.objectStore(n)));
  await finished;
  return result;
}
const all = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);
export const store = {
  people: () => tx('people', 'readonly', (p) => wrap(p.getAll())),
  savePerson: (p) => tx('people', 'readwrite', (o) => { o.put(p); }),
  /** Also wipes what their voice sounds like from every saved transcript. The words and the name stay. */
  removePerson: (id) => tx(['people', 'sessions'], 'readwrite', async (p, o) => {
    p.delete(id);
    for (const s of await wrap(o.getAll())) if (s.voices?.voices.some(([v]) => v === id)) { s.voices.voices = s.voices.voices.filter(([v]) => v !== id); o.put(s); }
  }),
  sessions: async () => (await tx('sessions', 'readonly', (s) => wrap(s.getAll()))).sort((a, b) => b.id - a.id),
  lines: (id) => tx('lines', 'readonly', (s) => wrap(s.getAll(all(id)))),
  saveSession: (s) => tx('sessions', 'readwrite', (o) => { o.put(s); }),
  saveLines: (lines) => tx('lines', 'readwrite', (o) => { for (const l of lines) o.put(l); }),
  removeLine: (session, id) => tx('lines', 'readwrite', (o) => { o.delete([session, id]); }),
  removeLines: (session, ids) => tx('lines', 'readwrite', (o) => { for (const id of ids) o.delete([session, id]); }),
  removeSession: (id) => tx(['sessions', 'lines'], 'readwrite', (s, l) => { s.delete(id); l.delete(all(id)); }),
};
