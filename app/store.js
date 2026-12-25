// Every line is written to the phone's own database the moment it is recognised.
const wrap = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
let opening;
const open = () => opening ??= new Promise((ok, no) => {
  const r = indexedDB.open('voicelog', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('sessions', { keyPath: 'id' });
    r.result.createObjectStore('lines', { keyPath: ['session', 'id'] });
  };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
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
  sessions: async () => (await tx('sessions', 'readonly', (s) => wrap(s.getAll()))).sort((a, b) => b.id - a.id),
  lines: (id) => tx('lines', 'readonly', (s) => wrap(s.getAll(all(id)))),
  saveSession: (s) => tx('sessions', 'readwrite', (o) => { o.put(s); }),
  saveLines: (lines) => tx('lines', 'readwrite', (o) => { for (const l of lines) o.put(l); }),
  removeLine: (session, id) => tx('lines', 'readwrite', (o) => { o.delete([session, id]); }),
  removeLines: (session, ids) => tx('lines', 'readwrite', (o) => { for (const id of ids) o.delete([session, id]); }),
  removeSession: (id) => tx(['sessions', 'lines'], 'readwrite', (s, l) => { s.delete(id); l.delete(all(id)); }),
};
