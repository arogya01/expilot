import { describe, expect, it } from "vitest";
import { createDecisionEngine, createStatsEngine } from "@expilot/stats";
import { extractNumbers, groundNumbers } from "../src/memo/grounding.js";
import { templateMemo } from "../src/memo/template.js";
import { NOW, STARTED_72H_AGO, makePrereg, makeResults } from "../../stats/test/fixtures.js";

const stats = createStatsEngine();
const decisions = createDecisionEngine();

function scenario(control: [number, number], a: [number, number], b?: [number, number]) {
  const prereg = makePrereg({ weights: b ? [25, 25] : [50], min: 50, max: 20000 });
  const results = makeResults({ primary: { control, variant_a: a, ...(b ? { variant_b: b } : {}) } });
  const report = stats.computeReport({ prereg, results, startedAt: STARTED_72H_AGO, now: NOW });
  const decision = decisions.decide(prereg, report, NOW);
  return { prereg, report, decision };
}

function lcg(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("grounding is sign-aware (review blocker: negative numbers)", () => {
  it("extractNumbers keeps the sign, reads leading-dot decimals and normalises non-ASCII digits", () => {
    const t = extractNumbers("lift -25.0%, CI -45.2% to 0.4%, p<.001, \u22123, \uFF19\uFF19, \u0669\u0669");
    expect(t.map((x) => [x.raw, x.value])).toEqual([
      ["-25.0%", -25],
      ["-45.2%", -45.2],
      ["0.4%", 0.4],
      [".001", 0.001],
      ["\u22123", -3],
      ["99", 99],
      ["99", 99],
    ]);
  });

  it("the deterministic template memo passes grounding for a negative-lift readout", () => {
    const s = scenario([1022, 168], [376, 46], [105, 12]);
    const memo = templateMemo({ ...s, now: NOW });
    expect(memo.summary).toMatch(/-\d/); // really contains a negative figure
    expect(groundNumbers(memo, s)).toEqual({ ok: true, ungroundedNumbers: [] });
  });

  it("fuzz: every template memo over 120 random scenarios grounds (was 1042/1500 failing)", () => {
    const rnd = lcg(7);
    let negatives = 0;
    for (let i = 0; i < 120; i += 1) {
      const n = (): number => 60 + Math.floor(rnd() * 3000);
      const arm = (): [number, number] => {
        const k = n();
        return [k, Math.max(5, Math.floor(k * (0.03 + rnd() * 0.3)))];
      };
      const s = scenario(arm(), arm(), rnd() < 0.5 ? arm() : undefined);
      const memo = templateMemo({ ...s, now: NOW });
      if (/-\d/.test(`${memo.summary} ${memo.bullets.join(" ")}`)) negatives += 1;
      const g = groundNumbers(memo, s);
      expect(g, `scenario ${i}: ${memo.summary}`).toEqual({ ok: true, ungroundedNumbers: [] });
    }
    expect(negatives).toBeGreaterThan(5);
  }, 60_000);

  it("a wrong-sign claim is rejected, an accurate signed or magnitude claim is accepted", () => {
    const s = scenario([1022, 168], [376, 46]);
    const median = s.report.primary.comparisons[0]!.relativeLift.median;
    expect(median).toBeLessThan(0);
    const memo = (t: string) => ({ headline: "h", summary: t, bullets: [], recommendation: "r", caveats: [] });
    const pct = (Math.abs(median) * 100).toFixed(1);
    expect(groundNumbers(memo(`relative lift of -${pct}%`), s).ok).toBe(true);
    expect(groundNumbers(memo(`conversion dropped ${pct}%`), s).ok).toBe(true);
    expect(groundNumbers(memo(`relative lift of +${pct}%`), s).ok).toBe(false);
    const up = scenario([1000, 100], [1000, 160]);
    const upMedian = (up.report.primary.comparisons[0]!.relativeLift.median * 100).toFixed(1);
    expect(groundNumbers(memo(`relative lift of ${upMedian}%`), up).ok).toBe(true);
    expect(groundNumbers(memo(`relative lift of -${upMedian}%`), up).ok).toBe(false);
  });

  it("closes the extraction bypasses: leading-dot decimals, fullwidth/Arabic-Indic digits, word numbers, percent matching a raw count", () => {
    const s = scenario([1000, 100], [1000, 160]);
    const memo = (t: string) => ({ headline: "h", summary: t, bullets: [], recommendation: "r", caveats: [] });
    expect(groundNumbers(memo("probability .87"), s).ok).toBe(false);
    expect(groundNumbers(memo("probability ٩٩٩"), s).ok).toBe(false);
    expect(groundNumbers(memo("probability of ８７%"), s).ok).toBe(false);
    expect(groundNumbers(memo("conversion doubling"), s).ok).toBe(false);
    expect(groundNumbers(memo("probability of ninety-seven percent"), s).ok).toBe(false);
    // 160 is a conversion COUNT, so "160%" and "100%" must not pass as percentages
    expect(groundNumbers(memo("conversion 160%"), s).ok).toBe(false);
    expect(groundNumbers(memo("160 conversions"), s).ok).toBe(true);
  });
});
