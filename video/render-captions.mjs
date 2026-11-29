// Renders each caption cue (out/expilot-demo.cues.json) to a transparent 1920x180 PNG in out/caps/.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const cues = JSON.parse(fs.readFileSync(path.join(here, 'out/expilot-demo.cues.json'), 'utf8'));
const dir = path.join(here, 'out/caps');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 180 } });
for (let i = 0; i < cues.length; i++) {
  const html = `<body style="margin:0;height:180px;display:flex;align-items:flex-end;justify-content:center;background:transparent">
  <div style="font:500 30px/1.35 -apple-system,'Helvetica Neue',Helvetica,Arial,sans-serif;color:#fff;background:rgba(0,0,0,.72);padding:10px 24px;border-radius:8px;text-align:center;white-space:pre-line">${esc(cues[i].text)}</div></body>`;
  await page.setContent(html);
  await page.screenshot({ path: path.join(dir, `cap-${String(i).padStart(4, '0')}.png`), omitBackground: true });
}
await browser.close();
console.log(`rendered ${cues.length} caption PNGs`);
