import { describe, expect, it } from "vitest";
import { computeSrm, expectedShares, srmChiSquare } from "../src/index.js";
import { makePrereg } from "./fixtures.js";

describe("srmChiSquare", () => {
  it("matches a hand-computed statistic and p-value (50/50, 550 vs 450)", () => {
    // chi2 = (550-500)^2/500 + (450-500)^2/500 = 10 ; p(df=1) = erfc(sqrt(5)) ~ 0.0015654
    const r = srmChiSquare({ control: 550, v: 450 }, { control: 0.5, v: 0.5 });
    expect(r.chiSquare).toBeCloseTo(10, 12);
    expect(r.df).toBe(1);
    expect(r.pValue).toBeCloseTo(0.0015654022580025, 9);
  });

  it("perfect split gives chi2 = 0 and p = 1", () => {
    const r = srmChiSquare({ control: 500, v: 500 }, { control: 0.5, v: 0.5 });
    expect(r.chiSquare).toBe(0);
    expect(r.pValue).toBe(1);
  });

  it("three arms with unequal weights, df = 2 (p = exp(-chi2/2))", () => {
    const r = srmChiSquare({ control: 520, a: 300, b: 180 }, { control: 0.5, a: 0.3, b: 0.2 });
    const chi = (20 * 20) / 500 + 0 + (20 * 20) / 200;
    expect(r.chiSquare).toBeCloseTo(chi, 12);
    expect(r.pValue).toBeCloseTo(Math.exp(-chi / 2), 12);
  });
});

describe("computeSrm", () => {
  const prereg = makePrereg(); // control 50 / variant 50

  it("expected shares: treatments weight/100, control remainder", () => {
    expect(expectedShares(makePrereg({ weights: [20, 30] }))).toEqual({ control: 0.5, variant_a: 0.2, variant_b: 0.3 });
  });

  it("is not evaluated below 100 total identities, even for a wild split", () => {
    const r = computeSrm(prereg, { control: 90, variant_a: 5 });
    expect(r.evaluated).toBe(false);
    expect(r.pValue).toBeNull();
    expect(r.flagged).toBe(false);
  });

  it("is evaluated at exactly 100 identities", () => {
    const r = computeSrm(prereg, { control: 50, variant_a: 50 });
    expect(r.evaluated).toBe(true);
    expect(r.flagged).toBe(false);
    expect(r.pValue).toBe(1);
  });

  it("flags a clear mismatch (p < 0.001) and not a mild one", () => {
    expect(computeSrm(prereg, { control: 600, variant_a: 400 }).flagged).toBe(true);
    expect(computeSrm(prereg, { control: 520, variant_a: 480 }).flagged).toBe(false);
  });

  it("threshold is the prereg srmAlpha: p = 0.0016 is flagged at 0.01 but not at 0.001", () => {
    const counts = { control: 550, variant_a: 450 };
    expect(computeSrm(prereg, counts).flagged).toBe(false);
    const strict = makePrereg({ srmAlpha: 0.01 });
    expect(computeSrm(strict, counts).flagged).toBe(true);
  });

  it("identities in an unregistered variant are flagged", () => {
    const r = computeSrm(prereg, { control: 500, variant_a: 480, ghost: 20 });
    expect(r.evaluated).toBe(true);
    expect(r.flagged).toBe(true);
    expect(r.pValue).toBe(0);
    expect(r.observed.ghost).toBe(20);
  });

  it("treats an omitted arm as zero identities", () => {
    const r = computeSrm(prereg, { control: 200 });
    expect(r.observed.variant_a).toBe(0);
    expect(r.flagged).toBe(true);
  });
});
