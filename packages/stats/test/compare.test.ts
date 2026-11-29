import { describe, expect, it } from "vitest";
import {
  betaPosterior,
  betaQuantile,
  expectedLoss,
  probBeatsControl,
  probBeatsControlMonteCarlo,
  probBest,
  probBestMonteCarlo,
  probHarm,
  ratioCdf,
  relativeChange,
} from "../src/index.js";

/** Independent reference: ln n! by summing logs (no dependency on the library's lnGamma). */
function lnFact(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}
const lnB = (a: number, b: number): number => lnFact(a - 1) + lnFact(b - 1) - lnFact(a + b - 1);

/** Evan Miller: P(B > A) for integer Beta params. */
function evanMiller(aA: number, bA: number, aB: number, bB: number): number {
  let total = 0;
  for (let i = 0; i <= aB - 1; i++) {
    total += Math.exp(lnB(aA + i, bA + bB) - Math.log(bB + i) - lnB(1 + i, bB) - lnB(aA, bA));
  }
  return total;
}

describe("betaPosterior", () => {
  it("uses a Beta(1,1) prior", () => {
    const p = betaPosterior(100, 20);
    expect(p.alpha).toBe(21);
    expect(p.beta).toBe(81);
    expect(p.mean).toBeCloseTo(21 / 102, 12);
    expect(p.ci95Low).toBeLessThan(p.mean);
    expect(p.ci95High).toBeGreaterThan(p.mean);
  });
  it("uniform posterior has 95% interval [0.025, 0.975]", () => {
    const p = betaPosterior(0, 0);
    expect(p.ci95Low).toBeCloseTo(0.025, 10);
    expect(p.ci95High).toBeCloseTo(0.975, 10);
  });
  it("quantile inverts the CDF", () => {
    expect(betaQuantile(0.5, 2, 2)).toBeCloseTo(0.5, 10);
  });
  it("rejects impossible counts", () => {
    expect(() => betaPosterior(10, 11)).toThrow(RangeError);
    expect(() => betaPosterior(10, -1)).toThrow(RangeError);
  });
});

describe("probBeatsControl", () => {
  const cases: Array<[number, number, number, number]> = [
    [11, 91, 15, 87], // 10/100 vs 14/100
    [21, 81, 30, 72],
    [6, 46, 4, 48],
    [101, 901, 121, 881],
  ];
  it.each(cases)("matches the Evan Miller closed form (A=%i/%i, B=%i/%i)", (aA, bA, aB, bB) => {
    const expected = evanMiller(aA, bA, aB, bB);
    const got = probBeatsControl({ alpha: aB, beta: bB }, { alpha: aA, beta: bA });
    expect(Math.abs(got - expected)).toBeLessThan(1e-6);
  });

  it("is 0.5 for identical posteriors", () => {
    expect(probBeatsControl({ alpha: 30, beta: 70 }, { alpha: 30, beta: 70 })).toBeCloseTo(0.5, 8);
  });

  it("is complementary when arms are swapped", () => {
    const a = { alpha: 40, beta: 160 };
    const b = { alpha: 55, beta: 145 };
    expect(probBeatsControl(a, b) + probBeatsControl(b, a)).toBeCloseTo(1, 8);
  });

  it("honors direction: lower is better flips the answer", () => {
    const control = { alpha: 40, beta: 160 };
    const lower = { alpha: 20, beta: 180 };
    expect(probBeatsControl(lower, control, "up")).toBeLessThan(0.01);
    expect(probBeatsControl(lower, control, "down")).toBeGreaterThan(0.99);
    expect(probBeatsControl(lower, control, "down") + probBeatsControl(lower, control, "up")).toBeCloseTo(1, 8);
  });

  it("agrees with the seeded Monte Carlo fallback", () => {
    const c = { alpha: 21, beta: 81 };
    const t = { alpha: 27, beta: 75 };
    const exact = probBeatsControl(t, c);
    const mc = probBeatsControlMonteCarlo(t, c, "up", 7, 200_000);
    expect(Math.abs(exact - mc)).toBeLessThan(0.005);
  });

  it("is accurate with very large, narrow posteriors", () => {
    const c = betaPosterior(100_000, 10_000);
    const t = betaPosterior(100_000, 10_000);
    expect(probBeatsControl(t, c)).toBeCloseTo(0.5, 6);
    const t2 = betaPosterior(100_000, 10_500);
    expect(probBeatsControl(t2, c)).toBeGreaterThan(0.99);
  });
});

describe("probBest", () => {
  it("two arms: sums to 1 and matches Evan Miller", () => {
    const a = { alpha: 21, beta: 81 };
    const b = { alpha: 30, beta: 72 };
    const [pa, pb] = probBest([a, b]);
    expect(pa! + pb!).toBeCloseTo(1, 7);
    expect(Math.abs(pb! - evanMiller(21, 81, 30, 72))).toBeLessThan(1e-6);
  });

  it("three identical arms are 1/3 each", () => {
    const x = { alpha: 25, beta: 75 };
    for (const p of probBest([x, x, x])) expect(p).toBeCloseTo(1 / 3, 7);
  });

  it("three distinct arms sum to 1 and agree with seeded Monte Carlo", () => {
    const arms = [
      { alpha: 21, beta: 81 },
      { alpha: 26, beta: 76 },
      { alpha: 31, beta: 71 },
    ];
    const exact = probBest(arms);
    expect(exact.reduce((s, p) => s + p, 0)).toBeCloseTo(1, 7);
    const mc = probBestMonteCarlo(arms, "up", 42, 200_000);
    exact.forEach((p, i) => expect(Math.abs(p - mc[i]!)).toBeLessThan(0.005));
    expect(exact[2]).toBeGreaterThan(exact[1]!);
    expect(exact[1]).toBeGreaterThan(exact[0]!);
  });

  it("direction down ranks the lowest rate best", () => {
    const arms = [
      { alpha: 21, beta: 81 },
      { alpha: 11, beta: 91 },
    ];
    const down = probBest(arms, "down");
    expect(down[1]).toBeGreaterThan(0.9);
    expect(down[0]! + down[1]!).toBeCloseTo(1, 7);
  });

  it("Monte Carlo is deterministic for a seed", () => {
    const arms = [
      { alpha: 5, beta: 9 },
      { alpha: 6, beta: 8 },
    ];
    expect(probBestMonteCarlo(arms, "up", 3, 5000)).toEqual(probBestMonteCarlo(arms, "up", 3, 5000));
  });
});

describe("relative lift", () => {
  const c = betaPosterior(1000, 100);
  const t = betaPosterior(1000, 130);

  it("ratio CDF is a CDF: monotone, 0 at 0, 1 at large k", () => {
    expect(ratioCdf(t, c, 0)).toBeCloseTo(0, 10);
    expect(ratioCdf(t, c, 50)).toBeCloseTo(1, 8);
    expect(ratioCdf(t, c, 1.2)).toBeLessThan(ratioCdf(t, c, 1.3));
  });

  it("P(ratio < 1) equals 1 - P(T beats C)", () => {
    expect(ratioCdf(t, c, 1)).toBeCloseTo(1 - probBeatsControl(t, c), 6);
  });

  it("interval is ordered and brackets the plug-in lift", () => {
    const l = relativeChange(t, c);
    expect(l.ci95Low).toBeLessThan(l.median);
    expect(l.median).toBeLessThan(l.ci95High);
    const plugin = 130 / 100 - 1;
    expect(l.ci95Low).toBeLessThan(plugin);
    expect(l.ci95High).toBeGreaterThan(plugin);
    expect(l.median).toBeCloseTo(plugin, 1);
    expect(l.mean).toBeGreaterThan(l.median - 0.05);
  });

  it("matches a seeded Monte Carlo of the ratio", () => {
    // 100k draws via the library sampler, quantile by sorting
    const n = 100_000;
    const draws: number[] = [];
    // import lazily to keep the test focused
    return import("../src/index.js").then(({ createRng, sampleBeta }) => {
      const rng = createRng(11);
      for (let i = 0; i < n; i++) draws.push(sampleBeta(t, rng) / sampleBeta(c, rng) - 1);
      draws.sort((a, b) => a - b);
      const l = relativeChange(t, c);
      expect(Math.abs(draws[Math.floor(n * 0.5)]! - l.median)).toBeLessThan(0.01);
      expect(Math.abs(draws[Math.floor(n * 0.025)]! - l.ci95Low)).toBeLessThan(0.02);
      expect(Math.abs(draws[Math.floor(n * 0.975)]! - l.ci95High)).toBeLessThan(0.02);
      const mean = draws.reduce((s, v) => s + v, 0) / n;
      expect(Math.abs(mean - l.mean)).toBeLessThan(0.01);
    });
  });
});

describe("expected loss", () => {
  const c = betaPosterior(500, 50);
  const t = betaPosterior(500, 70);

  it("is symmetric for identical posteriors", () => {
    const l = expectedLoss(c, c);
    expect(l.ifShipVariant).toBeCloseTo(l.ifKeepControl, 10);
    expect(l.ifShipVariant).toBeGreaterThan(0);
  });

  it("satisfies E[(T-C)+] - E[(C-T)+] = E[T] - E[C]", () => {
    const l = expectedLoss(t, c);
    expect(l.ifKeepControl - l.ifShipVariant).toBeCloseTo(t.mean - c.mean, 8);
  });

  it("shipping a clearly better variant has a tiny loss, keeping control a large one", () => {
    const l = expectedLoss(t, c);
    expect(l.ifShipVariant).toBeLessThan(0.005);
    expect(l.ifKeepControl).toBeGreaterThan(0.015);
  });

  it("direction down swaps the roles", () => {
    const l = expectedLoss(t, c, "down");
    expect(l.ifShipVariant).toBeGreaterThan(0.015);
    expect(l.ifKeepControl).toBeLessThan(0.005);
  });

  it("matches a Monte Carlo estimate of E[(C-T)+]", async () => {
    const { createRng, sampleBeta } = await import("../src/index.js");
    const rng = createRng(5);
    let s = 0;
    const n = 200_000;
    const a = betaPosterior(100, 10);
    const b = betaPosterior(100, 12);
    for (let i = 0; i < n; i++) s += Math.max(0, sampleBeta(a, rng) - sampleBeta(b, rng));
    expect(Math.abs(expectedLoss(b, a).ifShipVariant - s / n)).toBeLessThan(0.0005);
  });
});

describe("probHarm (guardrails)", () => {
  const c = betaPosterior(2000, 400);

  it("up metric: a clear drop is harm, equal is not, an improvement is not", () => {
    expect(probHarm(betaPosterior(2000, 300), c, "up", 0.02)).toBeGreaterThan(0.99);
    // identical posteriors with a 2% tolerance: harm is a minority outcome but not negligible (normal approx ~0.37)
    expect(probHarm(betaPosterior(2000, 400), c, "up", 0.02)).toBeCloseTo(0.37, 1);
    expect(probHarm(betaPosterior(2000, 500), c, "up", 0.02)).toBeLessThan(0.001);
  });

  it("down metric: a clear rise is harm, a drop is not", () => {
    expect(probHarm(betaPosterior(2000, 520), c, "down", 0.02)).toBeGreaterThan(0.99);
    expect(probHarm(betaPosterior(2000, 300), c, "down", 0.02)).toBeLessThan(0.001);
  });

  it("zero tolerance, identical posteriors: 0.5", () => {
    expect(probHarm(c, c, "up", 0)).toBeCloseTo(0.5, 6);
    expect(probHarm(c, c, "down", 0)).toBeCloseTo(0.5, 6);
  });

  it("larger tolerance means lower harm probability", () => {
    const t = betaPosterior(2000, 370);
    expect(probHarm(t, c, "up", 0.2)).toBeLessThan(probHarm(t, c, "up", 0.02));
  });

  it("relative tolerance: harm threshold sits at control * (1 - tol)", () => {
    // control mean ~0.2; 10% relative tolerance -> boundary ~0.18. Treatment centred on 0.18 is ~50/50.
    const control = betaPosterior(20000, 4000);
    const onBoundary = betaPosterior(20000, 3600);
    expect(probHarm(onBoundary, control, "up", 0.1)).toBeCloseTo(0.5, 1);
  });

  it("rejects negative tolerance", () => {
    expect(() => probHarm(c, c, "up", -0.1)).toThrow(RangeError);
  });
});
