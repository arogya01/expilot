import { describe, expect, it } from "vitest";
import { flagsmithInference, normalCdf } from "../src/index.js";

describe("normalCdf", () => {
  it.each([
    [0, 0.5],
    [1, 0.8413447460685429],
    [-1, 0.15865525393145707],
    [1.959963984540054, 0.975],
    [-3, 0.0013498980316301],
    [2.5, 0.9937903346742238],
    [3, 0.9986501019683699],
  ])("Phi(%f) = %f", (x, expected) => {
    expect(normalCdf(x)).toBeCloseTo(expected, 6);
  });
  it("saturates in the tails", () => {
    expect(normalCdf(40)).toBe(1);
    expect(normalCdf(-40)).toBe(0);
  });
});

const arm = (n: number, sum: number) => ({ n, sum, sum_squares: sum });

describe("flagsmithInference (contract 7.1)", () => {
  it("matches the delta-method formulas for a binomial metric", () => {
    const inf = flagsmithInference(arm(1000, 100), arm(1000, 150), "occurrence", "up");
    expect(inf).not.toBeNull();
    expect(inf!.lift).toBeCloseTo(0.5, 10);
    // var(lift) = tVar/(tN cMean^2) + tMean^2 cVar/(cN cMean^4); se ~ 0.181752
    const cVar = 90 / 999;
    const tVar = (150 - 22.5) / 999;
    const se = Math.sqrt(tVar / (1000 * 0.01) + (0.0225 * cVar) / (1000 * 0.0001));
    expect(inf!.ci_low).toBeCloseTo(0.5 - 1.959963984540054 * se, 10);
    expect(inf!.ci_high).toBeCloseTo(0.5 + 1.959963984540054 * se, 10);
    expect(inf!.chance_to_win).toBeCloseTo(normalCdf(0.5 / se), 10);
    expect(inf!.chance_to_win).toBeGreaterThan(0.99);
  });

  it("flips chance_to_win for a `down` metric but not the lift", () => {
    const up = flagsmithInference(arm(1000, 100), arm(1000, 150), "occurrence", "up")!;
    const down = flagsmithInference(arm(1000, 100), arm(1000, 150), "occurrence", "down")!;
    expect(down.lift).toBe(up.lift);
    expect(down.chance_to_win).toBeCloseTo(1 - up.chance_to_win, 12);
  });

  it("returns null below 50 identities in either arm (including control)", () => {
    expect(flagsmithInference(arm(49, 20), arm(500, 100), "occurrence", "up")).toBeNull();
    expect(flagsmithInference(arm(500, 100), arm(49, 20), "occurrence", "up")).toBeNull();
    expect(flagsmithInference(arm(50, 20), arm(50, 25), "occurrence", "up")).not.toBeNull();
  });

  it("applies the 5-conversion floor to occurrence metrics only", () => {
    expect(flagsmithInference(arm(500, 4), arm(500, 40), "occurrence", "up")).toBeNull();
    expect(flagsmithInference(arm(500, 40), arm(500, 4), "occurrence", "up")).toBeNull();
    expect(flagsmithInference(arm(500, 4), arm(500, 40), "count", "up")).not.toBeNull();
  });

  it("returns null when control mean is not positive", () => {
    expect(flagsmithInference(arm(500, 0), arm(500, 40), "count", "up")).toBeNull();
  });

  it("handles zero standard error (all-converting arms)", () => {
    const inf = flagsmithInference(arm(100, 100), arm(100, 100), "occurrence", "up")!;
    expect(inf.lift).toBe(0);
    expect(inf.ci_low).toBe(0);
    expect(inf.ci_high).toBe(0);
    expect(inf.chance_to_win).toBe(0.5);
  });
});
