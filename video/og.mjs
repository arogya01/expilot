import { chromium } from "playwright";
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await p.goto("http://localhost:4400/", { waitUntil: "networkidle" });
await p.addStyleTag({ content: ".annc,.nav{display:none!important} .hero-grid{padding-top:44px!important;grid-template-columns:1fr 1fr!important} .h1{font-size:66px!important} .lede,.fine{display:none!important}" });
await p.waitForTimeout(12000);
await p.screenshot({ path: "../site/og.png" });
await b.close();
