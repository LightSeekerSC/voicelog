import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
const read = (f) => fs.readFileSync(new URL(`../app/${f}`, import.meta.url), 'utf8');
test('the version shown in the app is the one the service worker installs', () => {
  assert.equal(read('app.js').match(/const APP = (\d+);/)[1], read('sw.js').match(/voicelog-app-(\d+)'/)[1]);
});
test('every app file is kept for offline use', () => {
  const sw = read('sw.js');
  for (const dir of ['', 'engine/']) for (const f of fs.readdirSync(new URL(`../app/${dir}`, import.meta.url))) if (/\.(js|css)$/.test(f) && f !== 'sw.js') assert.ok(sw.includes(`'${dir}${f}'`), dir + f);
});
