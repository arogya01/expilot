// Records one webm clip per scene against the landing page.
// Usage: npm run record -- [--base-url URL] [--scenes path] [--only id[,id]]
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const baseUrl = opt('base-url', 'http://localhost:4400');
const scenesPath = path.resolve(here, opt('scenes', 'scenes.json'));
const only = opt('only', '') ? opt('only', '').split(',') : null;
const rawDir = path.join(here, 'clips', 'raw');
fs.mkdirSync(rawDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const warn = (id, msg) => console.warn(`[warn] ${id}: ${msg}`);

function audioDuration(id) {
  const f = path.join(here, 'audio', `${id}.mp3`);
  if (!fs.existsSync(f)) return 0;
  try {
    const out = execFileSync('/opt/homebrew/bin/ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim();
    return parseFloat(out) || 0;
  } catch { return 0; }
}

const easedScroll = (page, getTarget, ms) => page.evaluate(async ({ getTarget, ms }) => {
  const max = document.documentElement.scrollHeight - innerHeight;
  const from = scrollY;
  const to = Math.max(0, Math.min(max, Function(`return (${getTarget})`)()));
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  await new Promise((resolve) => {
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / ms);
      window.scrollTo(0, from + (to - from) * ease(t));
      t < 1 ? requestAnimationFrame(step) : resolve();
    };
    requestAnimationFrame(step);
  });
}, { getTarget, ms });

async function exists(page, sel) {
  try { return (await page.locator(sel).count()) > 0; } catch { return false; }
}

// Accepts {scroll:{to}} nested form or flat {do:'scroll', to, ...} form.
function normalise(a) {
  if (!a || !a.do) return a;
  const { do: kind, ...rest } = a;
  return { [kind]: rest };
}

async function runAction(page, id, a) {
  a = normalise(a);
  try {
    if (a.scroll) {
      const sel = a.scroll.to;
      if (!(await exists(page, sel))) return warn(id, `scroll target missing: ${sel}`);
      const offset = a.scroll.offset ?? 0;
      await easedScroll(page, `document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().top + scrollY + ${offset}`, a.scroll.ms ?? 900);
    } else if (a.scrollBy) {
      await easedScroll(page, `scrollY + ${Number(a.scrollBy.px)}`, a.scrollBy.ms ?? 900);
    } else if (a.click) {
      if (!(await exists(page, a.click.sel))) return warn(id, `click target missing: ${a.click.sel}`);
      const loc = page.locator(a.click.sel).first();
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
      await loc.click({ timeout: 4000 });
    } else if (a.type) {
      if (!(await exists(page, a.type.sel))) return warn(id, `type target missing: ${a.type.sel}`);
      const loc = page.locator(a.type.sel).first();
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
      await loc.click({ timeout: 4000 });
      await page.keyboard.type(a.type.text, { delay: a.type.delayMs ?? 80 });
    } else if (a.clear) {
      if (!(await exists(page, a.clear.sel))) return warn(id, `clear target missing: ${a.clear.sel}`);
      await page.locator(a.clear.sel).first().fill('');
    } else if (a.wait) {
      await sleep(a.wait.ms ?? 500);
    } else warn(id, `unknown action ${JSON.stringify(a)}`);
  } catch (e) {
    warn(id, `action failed ${JSON.stringify(a)}: ${e.message.split('\n')[0]}`);
  }
}

const scenes = JSON.parse(fs.readFileSync(scenesPath, 'utf8'));
const browser = await chromium.launch();

for (const scene of scenes) {
  if (only && !only.includes(scene.id)) continue;
  const id = scene.id;
  const audio = audioDuration(id);
  const target = Math.max(scene.minSeconds ?? 0, audio > 0 ? audio + 0.4 : 0);
  const tmp = path.join(rawDir, `_tmp_${id}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  console.log(`[scene] ${id} target=${target.toFixed(2)}s (audio ${audio.toFixed(2)}s)`);

  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    reducedMotion: 'no-preference',
    recordVideo: { dir: tmp, size: { width: 1920, height: 1080 } },
  });
  const t0 = Date.now();
  const page = await ctx.newPage();
  const video = page.video();
  await page.addInitScript(() => { document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.zoom = '1.3333'; }); });
  try {
    await page.goto(baseUrl, { waitUntil: 'load', timeout: 20000 });
  } catch (e) { warn(id, `goto failed: ${e.message.split('\n')[0]}`); }
  await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
  if (scene.section && scene.section !== '#top') {
    if (await exists(page, scene.section)) {
      await page.evaluate((s) => {
        const el = document.querySelector(s);
        window.scrollTo({ top: el.getBoundingClientRect().top + scrollY, behavior: 'instant' });
      }, scene.section);
    } else warn(id, `section missing: ${scene.section}`);
  }
  await sleep(600);
  const ready = Date.now();
  const offset = (ready - t0) / 1000;

  for (const a of scene.actions ?? []) await runAction(page, id, a);

  const remaining = target * 1000 - (Date.now() - ready);
  if (remaining > 0) await sleep(remaining);
  else warn(id, `actions overran target by ${(-remaining / 1000).toFixed(1)}s`);
  const actual = (Date.now() - ready) / 1000;

  await ctx.close();
  const src = await video.path();
  const dest = path.join(rawDir, `${id}.webm`);
  fs.renameSync(src, dest);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.writeFileSync(path.join(rawDir, `${id}.json`), JSON.stringify({ id, offset, target: Math.max(target, actual) }, null, 2));
  console.log(`[done] ${dest} offset=${offset.toFixed(2)}s`);
}
await browser.close();
