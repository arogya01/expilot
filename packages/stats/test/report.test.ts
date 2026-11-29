import { StatsReportSchema } from "@expilot/contracts";
import { describe, expect, it } from "vitest";
import { computeReport, createStatsEngine, probBeatsControl } from "../src/index.js";
import { GUARD_EVENT, NOW, STARTED_72H_AGO, makePrereg, makeResults } from "./fixtures.js";

const run = (prereg = makePrereg(), results = makeResults({ primary: { control: [500, 50], variant_a: [500, 80] } }), startedAt: string | null = STARTED_72H_AGO) =>
  computeReport({ prereg, results, startedAt, now: NOW });

describe("computeReport", () => {
  it("produces a schema-valid report with correct posteriors and pBeatsControl", () => {
    const r = run();
    expect(() => StatsReportSchema.parse(r)).not.toThrow();
    expect(r.method).toBe("beta-binomial");
    expect(r.seed).toBe(1);
    const [control, variant] = r.primary.arms;
    expect(control?.variantKey).toBe("control");
    expect(control?.posterior.alpha).toBe(51);
    expect(control?.posterior.beta).toBe(451);
    expect(variant?.rate).toBeCloseTo(0.16, 12);
    const direct = probBeatsControl({ alpha: 81, beta: 421 }, { alpha: 51, beta: 451 });
    expect(r.primary.comparisons[0]?.pBeatsControl).toBeCloseTo(direct, 12);
    expect(r.primary.comparisons[0]?.pBeatsControl).toBeGreaterThan(0.95);
    expect(variant?.pBest).toBeCloseTo(r.primary.comparisons[0]!.pBeatsControl, 6);
    expect(control!.pBest! + variant!.pBest!).toBeCloseTo(1, 6);
  });

  it("is deterministic", () => {
    expect(run()).toEqual(run());
  });

  it("hides inference below 50 identities per arm (comparisons empty, pBest null)", () => {
    const r = run(makePrereg(), makeResults({ primary: { control: [49, 10], variant_a: [200, 40] } }));
    expect(r.primary.inference.visible).toBe(false);
    expect(r.primary.inference.hiddenReason).toBe("control has 49 identities (< 50)");
    expect(r.primary.comparisons).toEqual([]);
    expect(r.primary.arms.every((a) => a.pBest === null)).toBe(true);
    expect(r.primary.arms[0]?.posterior.alpha).toBe(11);
  });

  it("shows inference at exactly 50 identities and 5 conversions per arm", () => {
    const r = run(makePrereg(), makeResults({ primary: { control: [50, 5], variant_a: [50, 5] } }));
    expect(r.primary.inference.visible).toBe(true);
    expect(r.primary.comparisons[0]?.pBeatsControl).toBeCloseTo(0.5, 6);
  });

  it("hides inference below 5 conversions in an arm", () => {
    const r = run(makePrereg(), makeResults({ primary: { control: [500, 4], variant_a: [500, 40] } }));
    expect(r.primary.inference.visible).toBe(false);
    expect(r.primary.inference.hiddenReason).toBe("control has 4 conversions (< 5)");
  });

  it("honors a lower-is-better primary metric", () => {
    const prereg = makePrereg({ primaryDirection: "down" });
    const results = makeResults({ primary: { control: [500, 80], variant_a: [500, 50] }, primaryDirection: "down" });
    const r = run(prereg, results);
    expect(r.primary.comparisons[0]?.pBeatsControl).toBeGreaterThan(0.95);
    expect(r.primary.comparisons[0]?.relativeLift.median).toBeLessThan(0); // raw sign
    expect(r.primary.arms[1]?.pBest).toBeGreaterThan(0.95);
  });

  it("computes guardrail harm and breach", () => {
    const prereg = makePrereg({ guardrails: [{ event: GUARD_EVENT, direction: "down", tolerance: 0.1 }] });
    const results = makeResults({
      primary: { control: [1000, 100], variant_a: [1000, 100] },
      guardrails: [{ event: GUARD_EVENT, name: "guard_0", counts: { control: [1000, 50], variant_a: [1000, 90] } }],
    });
    const r = run(prereg, results);
    expect(r.guardrails).toHaveLength(1);
    expect(r.guardrails[0]?.comparisons[0]?.pHarm).toBeGreaterThan(0.95);
    expect(r.guardrails[0]?.comparisons[0]?.breached).toBe(true);
    expect(r.guardrails[0]?.breached).toBe(true);
    expect(r.guardrails[0]?.tolerance).toBe(0.1);
  });

  it("treats a guardrail Flagsmith did not return as zero conversions in every arm: assessable, not breached", () => {
    const prereg = makePrereg({ guardrails: [{ event: GUARD_EVENT }] });
    const r = run(prereg, makeResults({ primary: { control: [500, 50], variant_a: [500, 50] } }));
    expect(r.guardrails[0]?.inference.visible).toBe(true);
    expect(r.guardrails[0]?.breached).toBe(false);
  });

  it("guardrails use only the identities floor: sparse conversions are still assessed (review major)", () => {
    const prereg = makePrereg({ guardrails: [{ event: GUARD_EVENT, direction: "up", tolerance: 0.1 }] });
    const collapse = run(
      prereg,
      makeResults({ primary: { control: [500, 50], variant_a: [500, 80] }, guardrails: [{ event: GUARD_EVENT, name: "g", direction: "up", counts: { control: [500, 200], variant_a: [500, 3] } }] }),
    );
    expect(collapse.guardrails[0]?.inference.visible).toBe(true);
    expect(collapse.guardrails[0]?.comparisons[0]?.pHarm).toBeGreaterThan(0.99);
    expect(collapse.guardrails[0]?.breached).toBe(true);
    const fewIdentities = run(
      prereg,
      makeResults({ primary: { control: [500, 50], variant_a: [500, 80] }, guardrails: [{ event: GUARD_EVENT, name: "g", direction: "up", counts: { control: [40, 20], variant_a: [500, 3] } }] }),
    );
    expect(fewIdentities.guardrails[0]?.inference.visible).toBe(false);
    expect(fewIdentities.guardrails[0]?.inference.hiddenReason).toBe("control has 40 identities (< 50)");
  });

  it("measures elapsed time at the data's as_of, so a stale payload cannot satisfy the minimum duration (review minor)", () => {
    const prereg = makePrereg({ minDurationHours: 48 });
    const fresh = makeResults({ primary: { control: [500, 50], variant_a: [500, 50] } });
    const stale = { ...fresh, asOf: "2026-11-18T12:00:00.000Z" }; // data is 24h into a run that started 72h before NOW
    const r = computeReport({ prereg, results: stale, startedAt: STARTED_72H_AGO, now: NOW });
    expect(r.sample.elapsedHours).toBeCloseTo(24, 9);
    expect(r.sample.minDurationReached).toBe(false);
  });

  it("sample progress: fractions, min/max reached, duration", () => {
    const prereg = makePrereg({ min: 400, max: 600, minDurationHours: 48 });
    const r = run(prereg, makeResults({ primary: { control: [200, 20], variant_a: [500, 50] } }));
    expect(r.sample.arms.map((a) => a.fractionOfMin)).toEqual([0.5, 1]);
    expect(r.sample.progress).toBe(0.5);
    expect(r.sample.minSampleReached).toBe(false);
    expect(r.sample.maxSampleReached).toBe(false);
    expect(r.sample.elapsedHours).toBeCloseTo(72 - 1 / 60, 9); // measured at as_of (one minute before now)
    expect(r.sample.minDurationReached).toBe(true);
    const r2 = run(prereg, makeResults({ primary: { control: [600, 60], variant_a: [650, 65] } }), "2026-11-20T00:00:00.000Z");
    expect(r2.sample.minSampleReached).toBe(true);
    expect(r2.sample.maxSampleReached).toBe(true);
    expect(r2.sample.minDurationReached).toBe(false);
    expect(r2.sample.elapsedHours).toBeCloseTo(12 - 1 / 60, 9);
  });

  it("duration gate: unknown start fails a non-zero gate and passes a zero gate", () => {
    const results = makeResults({ primary: { control: [500, 50], variant_a: [500, 50] } });
    expect(run(makePrereg({ minDurationHours: 24 }), results, null).sample.minDurationReached).toBe(false);
    expect(run(makePrereg({ minDurationHours: 0 }), results, null).sample.minDurationReached).toBe(true);
    expect(run(makePrereg({ minDurationHours: 0 }), results, null).sample.elapsedHours).toBeNull();
  });

  it("propagates the simulated data label and as_of", () => {
    const r = run(makePrereg(), makeResults({ primary: { control: [500, 50], variant_a: [500, 50] }, dataLabel: "simulated" }));
    expect(r.dataLabel).toBe("simulated");
    expect(r.asOf).toBe("2026-11-20T11:59:00.000Z");
  });

  it("treats a missing primary metric as zero conversions (inference hidden)", () => {
    const results = { ...makeResults({ primary: { control: [500, 50], variant_a: [500, 50] } }), metrics: [] };
    const r = run(makePrereg(), results);
    expect(r.primary.inference.visible).toBe(false);
    expect(r.primary.arms[0]?.identities).toBe(500);
    expect(r.crossCheck.status).toBe("unavailable");
  });

  it("is available through the engine", () => {
    const e = createStatsEngine();
    const r = e.computeReport({ prereg: makePrereg(), results: makeResults({ primary: { control: [500, 50], variant_a: [500, 80] } }), startedAt: null, now: NOW });
    expect(r.primary.comparisons).toHaveLength(1);
  });

  it("supports three arms (two treatments) with a consistent pBest", () => {
    const prereg = makePrereg({ weights: [25, 25] });
    const r = run(prereg, makeResults({ primary: { control: [500, 50], variant_a: [250, 30], variant_b: [250, 40] } }));
    expect(r.primary.arms).toHaveLength(3);
    expect(r.primary.arms.reduce((s, a) => s + (a.pBest ?? 0), 0)).toBeCloseTo(1, 6);
    expect(r.primary.comparisons.map((c) => c.variantKey)).toEqual(["variant_a", "variant_b"]);
  });

  it("rejects inconsistent counts", () => {
    const results = makeResults({ primary: { control: [10, 20], variant_a: [500, 50] } });
    expect(() => run(makePrereg(), results)).toThrow(/conversions/);
  });
});

describe("cross-check", () => {
  const counts = { control: [500, 50], variant_a: [500, 80] } as Record<string, [number, number]>;
  const pb = () => run().primary.comparisons[0]!.pBeatsControl;

  it("agrees when Flagsmith is within 0.05", () => {
    const r = run(makePrereg(), makeResults({ primary: counts, flagsmith: { variant_a: { lift: 0.6, ci_low: 0.1, ci_high: 1.1, chance_to_win: pb() - 0.03 } } }));
    expect(r.crossCheck.status).toBe("agree");
    expect(r.crossCheck.rows[0]?.absDiff).toBeCloseTo(0.03, 9);
    expect(r.crossCheck.minorTolerance).toBe(0.05);
    expect(r.crossCheck.disagreeTolerance).toBe(0.15);
  });

  it("minor disagreement between 0.05 and 0.15, disagreement above", () => {
    const base = pb();
    const mk = (d: number) => run(makePrereg(), makeResults({ primary: counts, flagsmith: { variant_a: { lift: 0.6, ci_low: 0, ci_high: 1, chance_to_win: base - d } } })).crossCheck;
    expect(mk(0.1).status).toBe("minor_disagreement");
    expect(mk(0.3).status).toBe("disagree");
    expect(mk(0.3).notes.join(" ")).toMatch(/Neither number is declared wrong/);
  });

  it("is unavailable when Flagsmith hid inference or when ours is hidden", () => {
    const hiddenFs = run(makePrereg(), makeResults({ primary: counts, flagsmith: { variant_a: null } }));
    expect(hiddenFs.crossCheck.status).toBe("unavailable");
    expect(hiddenFs.crossCheck.rows[0]?.flagsmithChanceToWin).toBeNull();
    const hiddenOurs = run(makePrereg(), makeResults({ primary: { control: [10, 1], variant_a: [10, 2] } }));
    expect(hiddenOurs.crossCheck.status).toBe("unavailable");
  });

  it("mentions a Flagsmith SRM p-value when one is present", () => {
    const r = run(makePrereg(), makeResults({ primary: counts, srmP: 0.4, flagsmith: { variant_a: { lift: 0.6, ci_low: 0, ci_high: 1, chance_to_win: pb() } } }));
    expect(r.crossCheck.notes.join(" ")).toMatch(/SRM p-value of 0.4/);
  });
});
