// Tiny local server: node scripts/serve.mjs [port]  ->  http://localhost:8080/voicelog/
import http from 'http'; import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
const root = fileURLToPath(new URL('../app/', import.meta.url)), port = +process.argv[2] || 8080;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2' };
http.createServer((q, r) => {
  const url = decodeURIComponent(q.url.split('?')[0]);
  const f = path.join(root, url.replace(/^\/voicelog\//, '/').replace(/\/$/, '/index.html'));
  if (!url.startsWith('/voicelog/') || !f.startsWith(root) || !fs.existsSync(f)) { r.writeHead(url === '/' ? 302 : 404, { Location: '/voicelog/' }); return r.end(); }
  r.writeHead(200, { 'Content-Type': types[path.extname(f)] ?? 'application/octet-stream', 'Content-Length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(r);
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}/voicelog/`));
