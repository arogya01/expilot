import { chromium } from "playwright";
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 375, height: 812 } });
await p.goto("http://localhost:4400/", { waitUntil: "networkidle" });
await p.evaluate(async () => { for (const id of ["why","loop","rules","safety","gate","quickstart","closer"]) { document.getElementById(id).scrollIntoView(); await new Promise(r => setTimeout(r, 400)); } });
await p.fill("#gateInput", "complete_secure_checkout"); await p.click("[data-gate-submit]"); await p.waitForTimeout(1500);
console.log(await p.evaluate(() => { const W = document.documentElement.clientWidth; const bad = [...document.querySelectorAll("body *")].filter(e => e.getBoundingClientRect().right > W + 1 && getComputedStyle(e).position !== "fixed").map(e => e.tagName + "." + e.className + " " + Math.round(e.getBoundingClientRect().right)); return JSON.stringify({ sw: document.documentElement.scrollWidth, bad: bad.slice(0, 12) }); }));
await b.close();
