// Draws the app icons. Needs Playwright: node scripts/make-icons.mjs
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const art = (pad) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100%" height="100%"><rect width="100" height="100" fill="#17233d"/><g transform="translate(50 50) scale(${1 - pad}) translate(-50 -50)"><rect x="14" y="22" width="52" height="16" rx="8" fill="#5b8cff"/><rect x="34" y="42" width="52" height="16" rx="8" fill="#ffd84d"/><rect x="14" y="62" width="38" height="16" rx="8" fill="#ff7a3d"/></g></svg>`;
const b = await chromium.launch();
for (const [name, size, pad] of [['icon-192', 192, 0], ['icon-512', 512, 0], ['icon-maskable-512', 512, 0.22], ['apple-touch-icon', 180, 0.05]]) {
  const p = await b.newPage({ viewport: { width: size, height: size } });
  await p.setContent(`<body style="margin:0">${art(pad)}`);
  await p.screenshot({ path: new URL(`../app/icons/${name}.png`, import.meta.url).pathname });
}
await b.close();
