import { chromium } from "playwright";
const out = process.argv[2] || "shots";
const b = await chromium.launch();
for (const [name, vp] of [["d", { width: 1440, height: 900 }], ["m", { width: 375, height: 812 }]]) {
  const p = await b.newPage({ viewport: vp, colorScheme: "dark" });
  const errs = []; p.on("pageerror", e => errs.push(e.message)); p.on("console", m => m.type()==="error" && errs.push(m.text()));
  await p.goto("http://localhost:4400/", { waitUntil: "networkidle" });
  await p.waitForTimeout(name === "d" ? 14000 : 3000);
  await p.screenshot({ path: `${out}/${name}-0hero.png` });
  for (const id of ["why", "loop", "rules", "safety", "gate", "quickstart", "closer"]) {
    await p.evaluate(i => document.getElementById(i).scrollIntoView(), id);
    await p.waitForTimeout(3500);
    if (id === "gate") { await p.fill("#gateInput", "complete_secure_checkout"); await p.click("[data-gate-submit]"); await p.waitForTimeout(1800); }
    await p.screenshot({ path: `${out}/${name}-${id}.png` });
  }
  const sw = await p.evaluate(() => document.documentElement.scrollWidth);
  console.log(name, "scrollWidth", sw, "errors", JSON.stringify(errs));
}
await b.close();
