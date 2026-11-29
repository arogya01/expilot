import { DecisionSchema } from "@expilot/contracts";
import { describe, expect, it } from "vitest";
import { computeReport, createDecisionEngine, decide, requiredWinProbability } from "../src/index.js";
import { GUARD_EVENT, NOW, STARTED_72H_AGO, makePrereg, makeResults, type Counts, type PreregOptions } from "./fixtures.js";

interface Scenario {
  prereg?: PreregOptions;
  primary: Counts;
  guardrail?: Counts;
  startedAt?: string | null;
  dataLabel?: "live" | "simulated";
}

function decideFor(s: Scenario) {
  const guardrails = s.guardrail ? [{ event: `${GUARD_EVENT}_0`, name: "guard_0", counts: s.guardrail }] : [];
  const prereg = makePrereg({ ...s.prereg, guardrails: s.guardrail ? [{ direction: "down", tolerance: 0.1 }] : [] });
  const results = makeResults({ primary: s.primary, guardrails, dataLabel: s.dataLabel });
  const report = computeReport({ prereg, results, startedAt: s.startedAt === undefined ? STARTED_72H_AGO : s.startedAt, now: NOW });
  const d = decide(prereg, report, NOW);
  expect(() => DecisionSchema.parse(d)).not.toThrow();
  return { d, report, prereg };
}

describe("decision rules", () => {
  it("SHIP when the primary wins, min sample and duration are met, guardrails are clean", () => {
    const { d } = decideFor({ primary: { control: [500, 50], variant_a: [500, 80] }, guardrail: { control: [500, 25], variant_a: [500, 25] } });
    expect(d.kind).toBe("SHIP");
    expect(d.rule).toBe("PRIMARY_WIN");
    expect(d.winner).toBe("variant_a");
    expect(d.allowedCloseKeys).toEqual(["variant_a"]);
    expect(d.recommendedRollout).toBe("variant");
    expect(d.terminal).toBe(true);
    expect(d.peekingWarning).toBe(false);
    expect(d.likelyCauses).toEqual([]);
    expect(d.reasons.join(" ")).toMatch(/beats control/);
    expect(d.reasons.join(" ")).toMatch(/No guardrail shows harm/);
  });

  it("SHIP picks the clear best of several qualifying variants", () => {
    const { d, report } = decideFor({
      prereg: { weights: [25, 25], min: 100, max: 250 },
      primary: { control: [500, 50], variant_a: [250, 38], variant_b: [250, 70] },
    });
    expect(report.primary.comparisons.every((c) => c.pBeatsControl >= 0.95)).toBe(true);
    expect(d.kind).toBe("SHIP");
    expect(d.winner).toBe("variant_b");
    expect(d.reasons.join(" ")).toMatch(/best of all 3 arms/);
  });

  it("does NOT ship one of two practically tied variants that both beat control pairwise (review major)", () => {
    const { d, report } = decideFor({
      prereg: { weights: [25, 25], min: 100, max: 5000 },
      primary: { control: [1000, 100], variant_a: [500, 65], variant_b: [500, 66] },
    });
    const [a, b] = report.primary.comparisons;
    expect(a!.pBeatsControl).toBeGreaterThan(0.95);
    expect(b!.pBeatsControl).toBeGreaterThan(0.95);
    const best = Math.max(...report.primary.arms.map((x) => x.pBest ?? 0));
    expect(best).toBeLessThan(0.7);
    expect(d.kind).toBe("KEEP_RUNNING");
    expect(d.rule).toBe("NO_WINNER_YET");
    expect(d.reasons.join(" ")).toMatch(/practically tied|not the clear best/);
  });

  it("at the maximum sample two tied variants give INCONCLUSIVE, not SHIP", () => {
    const { d } = decideFor({
      prereg: { weights: [25, 25], min: 100, max: 500 },
      primary: { control: [1000, 100], variant_a: [500, 65], variant_b: [500, 66] },
    });
    expect(d.kind).toBe("INCONCLUSIVE");
    expect(d.allowedCloseKeys).toEqual(["control"]);
  });

  it("ignores a qualifier that is not the best only when below threshold", () => {
    const { d } = decideFor({
      prereg: { weights: [25, 25] },
      primary: { control: [500, 50], variant_a: [250, 26], variant_b: [250, 50] },
    });
    expect(d.kind).toBe("SHIP");
    expect(d.winner).toBe("variant_b");
  });

  it("uses the prereg win threshold, not a hard-coded 0.95", () => {
    // max sample reached, so the pre-registered threshold itself applies (no sequential-look penalty)
    const base = { primary: { control: [500, 50], variant_a: [500, 74] } as Counts, prereg: { max: 500 } };
    const loose = decideFor(base);
    const p = loose.report.primary.comparisons[0]!.pBeatsControl;
    expect(p).toBeGreaterThan(0.95);
    expect(p).toBeLessThan(0.999);
    expect(loose.d.kind).toBe("SHIP");
    const strict = decideFor({ ...base, prereg: { max: 500, winThreshold: 0.999 } });
    expect(strict.d.kind).toBe("INCONCLUSIVE");
    expect(strict.d.rule).toBe("MAX_SAMPLE_NO_WINNER");
  });

  it("KEEP_RUNNING below min sample, even with a huge apparent win (peeking warning)", () => {
    const { d } = decideFor({ prereg: { min: 500 }, primary: { control: [100, 10], variant_a: [100, 40] } });
    expect(d.kind).toBe("KEEP_RUNNING");
    expect(d.rule).toBe("BELOW_MIN_SAMPLE");
    expect(d.peekingWarning).toBe(true);
    expect(d.terminal).toBe(false);
    expect(d.allowedCloseKeys).toEqual([]);
    expect(d.recommendedRollout).toBeNull();
    expect(d.winner).toBeNull();
    expect(d.reasons.join(" ")).toMatch(/Minimum sample not reached/);
  });

  it("KEEP_RUNNING below min duration even when sample is met and the primary wins", () => {
    const { d } = decideFor({ prereg: { minDurationHours: 100 }, primary: { control: [500, 50], variant_a: [500, 80] } });
    expect(d.kind).toBe("KEEP_RUNNING");
    expect(d.rule).toBe("BELOW_MIN_DURATION");
    expect(d.reasons.join(" ")).toMatch(/72\.0 of 100 hours/);
    expect(d.peekingWarning).toBe(true);
  });

  it("an unknown start time blocks a duration-gated ship", () => {
    const { d } = decideFor({ prereg: { minDurationHours: 24 }, primary: { control: [500, 50], variant_a: [500, 80] }, startedAt: null });
    expect(d.rule).toBe("BELOW_MIN_DURATION");
    expect(d.reasons.join(" ")).toMatch(/start time is unknown/);
  });

  it("both gates unmet: rule is BELOW_MIN_SAMPLE and both reasons appear", () => {
    const { d } = decideFor({ prereg: { min: 500, minDurationHours: 100 }, primary: { control: [100, 10], variant_a: [100, 12] } });
    expect(d.rule).toBe("BELOW_MIN_SAMPLE");
    expect(d.reasons.join(" ")).toMatch(/Minimum duration not reached/);
  });

  it("INCONCLUSIVE at max sample with no winner, keep control, shows expected loss", () => {
    const { d } = decideFor({ prereg: { max: 1000 }, primary: { control: [1000, 100], variant_a: [1000, 102] } });
    expect(d.kind).toBe("INCONCLUSIVE");
    expect(d.rule).toBe("MAX_SAMPLE_NO_WINNER");
    expect(d.allowedCloseKeys).toEqual(["control"]);
    expect(d.recommendedRollout).toBe("control");
    expect(d.terminal).toBe(true);
    expect(d.peekingWarning).toBe(false);
    expect(d.reasons.join(" ")).toMatch(/expected loss if shipped/);
    expect(d.reasons.join(" ")).toMatch(/Keep control/);
  });

  it("KEEP_RUNNING (NO_WINNER_YET) when gates are met, no winner, below max", () => {
    const { d } = decideFor({ prereg: { max: 5000 }, primary: { control: [500, 50], variant_a: [500, 52] } });
    expect(d.kind).toBe("KEEP_RUNNING");
    expect(d.rule).toBe("NO_WINNER_YET");
    expect(d.peekingWarning).toBe(true);
  });

  it("INCONCLUSIVE with hidden inference at max sample explains why", () => {
    const { d } = decideFor({ prereg: { min: 100, max: 200 }, primary: { control: [300, 2], variant_a: [300, 3] } });
    expect(d.kind).toBe("INCONCLUSIVE");
    expect(d.reasons.join(" ")).toMatch(/Inference is hidden: control has 2 conversions/);
  });

  it("ROLL_BACK on guardrail harm, even before min sample", () => {
    const { d, report } = decideFor({
      prereg: { min: 500 },
      primary: { control: [80, 8], variant_a: [80, 8] },
      guardrail: { control: [80, 8], variant_a: [80, 40] },
    });
    expect(report.sample.minSampleReached).toBe(false);
    expect(d.kind).toBe("ROLL_BACK");
    expect(d.rule).toBe("GUARDRAIL_HARM");
    expect(d.allowedCloseKeys).toEqual(["control"]);
    expect(d.recommendedRollout).toBe("control");
    expect(d.terminal).toBe(true);
    expect(d.reasons[0]).toMatch(/guard_0.*variant_a.*tolerance/);
  });

  it("ROLL_BACK beats a primary win", () => {
    const { d, report } = decideFor({
      primary: { control: [1000, 100], variant_a: [1000, 160] },
      guardrail: { control: [1000, 50], variant_a: [1000, 110] },
    });
    expect(report.primary.comparisons[0]!.pBeatsControl).toBeGreaterThan(0.99);
    expect(d.kind).toBe("ROLL_BACK");
  });

  it("guardrail harm that is not yet conclusive does not roll back", () => {
    const { d } = decideFor({
      prereg: { min: 500 },
      primary: { control: [80, 8], variant_a: [80, 8] },
      guardrail: { control: [80, 8], variant_a: [80, 9] },
    });
    expect(d.kind).toBe("KEEP_RUNNING");
  });

  it("INVALID when SRM fails, with likely causes", () => {
    const { d, report } = decideFor({ primary: { control: [600, 60], variant_a: [400, 40] } });
    expect(report.srm.flagged).toBe(true);
    expect(d.kind).toBe("INVALID");
    expect(d.rule).toBe("SRM_FAILED");
    expect(d.allowedCloseKeys).toEqual(["control"]);
    expect(d.recommendedRollout).toBe("control");
    expect(d.likelyCauses.length).toBeGreaterThan(2);
    expect(d.terminal).toBe(true);
  });

  it("SRM beats a primary win", () => {
    const { d } = decideFor({ primary: { control: [600, 50], variant_a: [400, 80] } });
    expect(d.kind).toBe("INVALID");
  });

  it("SRM beats guardrail harm", () => {
    const { d, report } = decideFor({
      primary: { control: [600, 60], variant_a: [400, 40] },
      guardrail: { control: [600, 30], variant_a: [400, 60] },
    });
    expect(report.guardrails[0]!.breached).toBe(true);
    expect(d.kind).toBe("INVALID");
  });

  it("SRM beats KEEP_RUNNING (below min sample)", () => {
    const { d } = decideFor({ prereg: { min: 5000, max: 9000 }, primary: { control: [600, 60], variant_a: [400, 40] } });
    expect(d.kind).toBe("INVALID");
  });

  it("SRM is not applied below 100 total identities", () => {
    const { d, report } = decideFor({ primary: { control: [90, 9], variant_a: [8, 1] } });
    expect(report.srm.evaluated).toBe(false);
    expect(d.kind).toBe("KEEP_RUNNING");
    expect(d.rule).toBe("BELOW_MIN_SAMPLE");
  });

  it("SRM threshold comes from the prereg (p = 0.0016 is INVALID only at alpha 0.01)", () => {
    const primary = { control: [550, 55], variant_a: [450, 45] } as Counts;
    expect(decideFor({ primary }).d.kind).not.toBe("INVALID");
    const strictPrereg = makePrereg({ srmAlpha: 0.01 });
    const results = makeResults({ primary });
    const report = computeReport({ prereg: strictPrereg, results, startedAt: STARTED_72H_AGO, now: NOW });
    expect(decide(strictPrereg, report, NOW).kind).toBe("INVALID");
  });

  it("lower-is-better primary metric ships the lower variant", () => {
    const prereg = makePrereg({ primaryDirection: "down" });
    const results = makeResults({ primary: { control: [500, 80], variant_a: [500, 50] }, primaryDirection: "down" });
    const report = computeReport({ prereg, results, startedAt: STARTED_72H_AGO, now: NOW });
    const d = decide(prereg, report, NOW);
    expect(d.kind).toBe("SHIP");
    expect(d.winner).toBe("variant_a");
  });

  it("a worse variant is never shipped", () => {
    const { d } = decideFor({ prereg: { max: 1000 }, primary: { control: [1000, 150], variant_a: [1000, 100] } });
    expect(d.kind).toBe("INCONCLUSIVE");
    expect(d.winner).toBeNull();
  });

  it("carries the simulated data label and timestamp", () => {
    const { d } = decideFor({ primary: { control: [500, 50], variant_a: [500, 80] }, dataLabel: "simulated" });
    expect(d.dataLabel).toBe("simulated");
    expect(d.evaluatedAt).toBe(NOW.toISOString());
  });

  it("never SHIPs while a guardrail cannot be assessed (review major)", () => {
    const sparse = { control: [40, 1], variant_a: [40, 2] } as Counts; // below the identities floor
    const early = decideFor({ prereg: { min: 50, max: 2000 }, primary: { control: [500, 50], variant_a: [500, 80] }, guardrail: sparse });
    expect(early.d.kind).toBe("KEEP_RUNNING");
    expect(early.d.rule).toBe("NO_WINNER_YET");
    expect(early.d.reasons.join(" ")).toMatch(/never issued while a guardrail cannot be assessed: guard_0/);
    const atMax = decideFor({ prereg: { min: 50, max: 500 }, primary: { control: [500, 50], variant_a: [500, 80] }, guardrail: sparse });
    expect(atMax.d.kind).toBe("INCONCLUSIVE");
  });

  it("rolls back on guardrail harm hidden by the old 5-conversion floor (review major regressions)", () => {
    const prim = { control: [500, 50], variant_a: [500, 80] } as Counts;
    // (1) an "up" guardrail collapsing to 3 events
    const up = (() => {
      const p = makePrereg({ guardrails: [{ direction: "up", tolerance: 0.1 }] });
      const results = makeResults({ primary: prim, guardrails: [{ event: `${GUARD_EVENT}_0`, name: "guard_0", direction: "up", counts: { control: [500, 200], variant_a: [500, 3] } }] });
      return decide(p, computeReport({ prereg: p, results, startedAt: STARTED_72H_AGO, now: NOW }), NOW);
    })();
    expect(up.kind).toBe("ROLL_BACK");
    expect(up.rule).toBe("GUARDRAIL_HARM");
    // (2) a "down" error metric: 0 errors in control, 80 in the variant; (3) 4 errors vs 40
    expect(decideFor({ primary: prim, guardrail: { control: [500, 0], variant_a: [500, 80] } }).d.kind).toBe("ROLL_BACK");
    expect(decideFor({ primary: prim, guardrail: { control: [500, 4], variant_a: [500, 40] } }).d.kind).toBe("ROLL_BACK");
  });

  it("sequential-look protection: before the max sample a SHIP needs the stricter probability (review major)", () => {
    const winRate = { control: [500, 50], variant_a: [500, 76] } as Counts;
    const early = decideFor({ prereg: { min: 100, max: 2000 }, primary: winRate });
    const p = early.report.primary.comparisons[0]!.pBeatsControl;
    expect(p).toBeGreaterThan(0.95);
    expect(p).toBeLessThan(requiredWinProbability(0.95, false));
    expect(early.d.kind).toBe("KEEP_RUNNING");
    expect(early.d.reasons.join(" ")).toMatch(/stricter .* required before the maximum sample/);
    const final = decideFor({ prereg: { min: 100, max: 500 }, primary: winRate });
    expect(final.d.kind).toBe("SHIP");
    expect(requiredWinProbability(0.95, true)).toBe(0.95);
    expect(requiredWinProbability(0.95, false)).toBeCloseTo(0.995, 12);
  });

  it("is exposed through the engine and is pure", () => {
    const prereg = makePrereg();
    const report = computeReport({ prereg, results: makeResults({ primary: { control: [500, 50], variant_a: [500, 80] } }), startedAt: STARTED_72H_AGO, now: NOW });
    const engine = createDecisionEngine();
    expect(engine.decide(prereg, report, NOW)).toEqual(decide(prereg, report, NOW));
  });
});
