import { chromium } from "playwright";
const b = await chromium.launch(); const p = await b.newPage();
const r = await p.goto("https://expilot.vercel.app/"); console.log(r.status(), await p.title(), p.url());
await b.close();
