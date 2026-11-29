import { describe, expect, it } from "vitest";
import { createStatsEngine, sampleSize } from "../src/index.js";

describe("sampleSize", () => {
  it("matches the formula computed by hand with textbook z values (10% -> 12%)", () => {
    const z = 1.959964;
    const zb = 0.841621;
    const p1 = 0.1;
    const p2 = 0.12;
    const pbar = 0.11;
    const n = ((z * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) / (p2 - p1)) ** 2;
    const plan = sampleSize({ baselineRate: 0.1, mde: 0.2 });
    expect(plan.perArm).toBe(Math.ceil(n));
    expect(plan.perArm).toBe(3841);
    expect(plan.total).toBe(2 * 3841);
    expect(plan.method).toBe("two-proportion-z");
    expect(plan.alpha).toBe(0.05);
    expect(plan.power).toBe(0.8);
  });

  it("smaller effects need more traffic; higher power needs more traffic", () => {
    expect(sampleSize({ baselineRate: 0.1, mde: 0.1 }).perArm).toBeGreaterThan(sampleSize({ baselineRate: 0.1, mde: 0.2 }).perArm);
    expect(sampleSize({ baselineRate: 0.1, mde: 0.2, power: 0.9 }).perArm).toBeGreaterThan(sampleSize({ baselineRate: 0.1, mde: 0.2 }).perArm);
  });

  it("total counts every arm", () => {
    const p = sampleSize({ baselineRate: 0.2, mde: 0.1, treatmentArms: 3 });
    expect(p.total).toBe(p.perArm * 4);
  });

  it("is deterministic and exposed on the engine", () => {
    const e = createStatsEngine();
    expect(e.sampleSize({ baselineRate: 0.05, mde: 0.25 })).toEqual(sampleSize({ baselineRate: 0.05, mde: 0.25 }));
  });

  it("rejects invalid input", () => {
    expect(() => sampleSize({ baselineRate: 0, mde: 0.1 })).toThrow(RangeError);
    expect(() => sampleSize({ baselineRate: 1, mde: 0.1 })).toThrow(RangeError);
    expect(() => sampleSize({ baselineRate: 0.5, mde: 0 })).toThrow(RangeError);
    expect(() => sampleSize({ baselineRate: 0.6, mde: 0.8 })).toThrow(RangeError);
    expect(() => sampleSize({ baselineRate: 0.1, mde: 0.1, treatmentArms: 0 })).toThrow(RangeError);
  });
});

describe("sampleSize direction and multiplicity (review minor)", () => {
  it("a down primary plans for p2 = baseline * (1 - mde), (10% -> 8% needs 3213 per arm, NOT more than 10% -> 12%; the review claimed 4.6% more, which is wrong)", () => {
    const up = sampleSize({ baselineRate: 0.1, mde: 0.2 });
    const down = sampleSize({ baselineRate: 0.1, mde: 0.2, direction: "down" });
    expect(down.perArm).toBe(3213);
    expect(down.perArm).toBeLessThan(up.perArm);
    expect(sampleSize({ baselineRate: 0.1, mde: 0.2, direction: "up" })).toEqual(up);
    expect(() => sampleSize({ baselineRate: 0.1, mde: 1, direction: "down" })).toThrow(RangeError);
  });

  it("Bonferroni-splits alpha across treatments: more arms need more identities per arm, and plan.alpha is the per-comparison alpha", () => {
    const one = sampleSize({ baselineRate: 0.02, mde: 0.5, treatmentArms: 1 });
    const two = sampleSize({ baselineRate: 0.02, mde: 0.5, treatmentArms: 2 });
    expect(two.perArm).toBeGreaterThan(one.perArm);
    expect(two.alpha).toBeCloseTo(0.025, 12);
    expect(one.alpha).toBe(0.05);
    expect(two.total).toBe(two.perArm * 3);
  });
});
