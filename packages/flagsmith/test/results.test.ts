import { describe, expect, it } from "vitest";
import { ContractError, ExperimentDetailSchema, FlagsmithResultsObjectSchema, type FlagsmithAdmin } from "@expilot/contracts";
import { createFlagsmithAdmin, normalizeResults, pollResults } from "../src/index.js";
import { API_URL, ENV_KEY, HASH, ORG_KEY, TARGET, jsonResponse, makeAudit, makeClock, makeGuard, preregBody, stubFetch } from "./helpers.js";

const detail = ExperimentDetailSchema.parse({
  id: 3,
  feature: { id: 11, name: TARGET, multivariate_options: [] },
  name: TARGET,
  status: "running",
  // Deliberately NOT in prereg order: the guardrail attachment comes first.
  metrics: [
    { id: 52, metric: 32, metric_name: "Refund requested", aggregation: "occurrence", direction: "down", expected_direction: "not_increase" },
    { id: 51, metric: 31, metric_name: "Checkout completed", aggregation: "occurrence", direction: "up", expected_direction: "increase" },
  ],
  experiment_rollout: null,
});

const results = FlagsmithResultsObjectSchema.parse({
  as_of: "2026-11-26T01:00:00Z",
  last_error_at: null,
  refresh_requested_at: "2026-11-26T00:59:00Z",
  is_final: false,
  payload: {
    srm_p_value: null,
    metrics: [
      {
        metric_id: 32,
        variants: { control: { n: 100, sum: 5, sum_squares: 5 }, buy_now: { n: 98, sum: 9, sum_squares: 9 } },
        inference: { buy_now: null },
      },
      {
        metric_id: 31,
        variants: { control: { n: 100, sum: 11, sum_squares: 11 }, buy_now: { n: 98, sum: 20, sum_squares: 20 } },
        inference: { buy_now: { lift: 0.8, ci_low: 0.1, ci_high: 1.5, chance_to_win: 0.97 } },
      },
    ],
  },
});

const base = { experimentKey: TARGET, experiment: detail, prereg: preregBody(), dataLabel: "live" as const, fetchedAt: "2026-11-26T01:00:05Z" };

describe("normalizeResults", () => {
  it("orders primary first, maps by metric_id (not index) and builds control-first arms", () => {
    const n = normalizeResults({ ...base, results });
    expect(n.metrics.map((m) => m.metricName)).toEqual(["Checkout completed", "Refund requested"]);
    const primary = n.metrics[0]!;
    expect(primary.metricId).toBe(31);
    expect(primary.event).toBe("checkout_completed");
    expect(primary.arms.map((a) => a.variantKey)).toEqual(["control", "buy_now"]);
    expect(primary.arms[0]).toMatchObject({ isControl: true, identities: 100, conversions: 11, mean: 0.11 });
    expect(primary.arms[1]).toMatchObject({ isControl: false, identities: 98, conversions: 20 });
    expect(primary.arms[1]?.mean).toBeCloseTo(20 / 98, 12);
    expect(primary.flagsmithInference["buy_now"]).toEqual({ lift: 0.8, ci_low: 0.1, ci_high: 1.5, chance_to_win: 0.97 });
    expect(n.metrics[1]?.flagsmithInference["buy_now"]).toBeNull();
    expect(n.metrics[1]?.direction).toBe("down");
  });

  it("derives identities from the primary metric and passes metadata through", () => {
    const n = normalizeResults({ ...base, results, dataLabel: "simulated" });
    expect(n.identitiesByArm).toEqual({ control: 100, buy_now: 98 });
    expect(n.totalIdentities).toBe(198);
    expect(n).toMatchObject({
      experimentKey: TARGET,
      experimentId: 3,
      asOf: "2026-11-26T01:00:00Z",
      refreshRequestedAt: "2026-11-26T00:59:00Z",
      lastErrorAt: null,
      isFinal: false,
      dataLabel: "simulated",
      flagsmithSrmPValue: null,
      fetchedAt: "2026-11-26T01:00:05Z",
    });
  });

  it("fills omitted arms with zeros and treats missing inference as hidden (null)", () => {
    const sparse = FlagsmithResultsObjectSchema.parse({
      ...results,
      payload: { srm_p_value: 0.4, metrics: [{ metric_id: 31, variants: { control: { n: 10, sum: 1, sum_squares: 1 } } }] },
    });
    const n = normalizeResults({ ...base, results: sparse });
    expect(n.metrics).toHaveLength(1); // guardrail not returned -> omitted
    expect(n.metrics[0]?.arms[1]).toMatchObject({ variantKey: "buy_now", identities: 0, conversions: 0, mean: null });
    expect(n.metrics[0]?.flagsmithInference["buy_now"]).toBeNull();
    expect(n.flagsmithSrmPValue).toBe(0.4);
  });

  it("throws ContractError when there is no payload yet", () => {
    expect(() => normalizeResults({ ...base, results: { ...results, payload: null } })).toThrow(ContractError);
  });

  it("throws when the primary metric is missing from the results", () => {
    const noPrimary = FlagsmithResultsObjectSchema.parse({
      ...results,
      payload: { srm_p_value: null, metrics: [{ metric_id: 32, variants: { control: { n: 1, sum: 0, sum_squares: 0 } } }] },
    });
    expect(() => normalizeResults({ ...base, results: noPrimary })).toThrow(/Primary metric/);
  });

  it("carries identities of a variant that is not pre-registered into identitiesByArm so SRM can flag it (no throw)", () => {
    const rogue = FlagsmithResultsObjectSchema.parse({
      ...results,
      payload: {
        srm_p_value: null,
        metrics: [{ metric_id: 31, variants: { control: { n: 1, sum: 0, sum_squares: 0 }, rogue: { n: 5, sum: 0, sum_squares: 0 } } }],
      },
    });
    const n = normalizeResults({ ...base, results: rogue });
    expect(n.identitiesByArm).toEqual({ control: 1, buy_now: 0, rogue: 5 });
    expect(n.totalIdentities).toBe(6);
    expect(n.metrics[0]?.arms.map((a) => a.variantKey)).toEqual(["control", "buy_now"]);
  });

  it("an unknown variant with zero identities is ignored", () => {
    const zero = FlagsmithResultsObjectSchema.parse({
      ...results,
      payload: {
        srm_p_value: null,
        metrics: [{ metric_id: 31, variants: { control: { n: 3, sum: 0, sum_squares: 0 }, rogue: { n: 0, sum: 0, sum_squares: 0 } } }],
      },
    });
    expect(normalizeResults({ ...base, results: zero }).metrics[0]?.arms).toHaveLength(2);
  });

  it("non-occurrence aggregations keep sum-based means and null conversions", () => {
    const d = ExperimentDetailSchema.parse({
      ...detail,
      metrics: [{ id: 51, metric: 31, metric_name: "Checkout completed", aggregation: "sum", direction: "up", expected_direction: "increase" }],
    });
    const r = FlagsmithResultsObjectSchema.parse({
      ...results,
      payload: { srm_p_value: null, metrics: [{ metric_id: 31, variants: { control: { n: 10, sum: 25, sum_squares: 80 }, buy_now: { n: 10, sum: 30, sum_squares: 100 } } }] },
    });
    const arm = normalizeResults({ ...base, experiment: d, results: r }).metrics[0]!.arms[0]!;
    expect(arm.conversions).toBeNull();
    expect(arm.mean).toBe(2.5);
    expect(arm.sumSquares).toBe(80);
  });
});

// ---------------------------------------------------------------------------

function adminWith(bodies: unknown[], clock = makeClock()) {
  let i = 0;
  const stub = stubFetch(() => jsonResponse(200, bodies[Math.min(i++, bodies.length - 1)]));
  const admin: FlagsmithAdmin = createFlagsmithAdmin(
    { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
    { experimentKey: TARGET, preregHash: () => HASH, guard: makeGuard(), audit: makeAudit(), clock, fetch: stub.fetch },
  );
  return { admin, clock, ...stub };
}

const payload = { srm_p_value: null, metrics: [] };
const wrap = (r: Record<string, unknown>) => ({ results: { is_final: false, payload: null, ...r } });

describe("pollResults", () => {
  const requestedAt = "2026-11-26T00:00:00.000Z";

  it("returns immediately when as_of already covers the server's refresh request", async () => {
    const t = adminWith([wrap({ as_of: "2026-11-26T00:00:05Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload })]);
    const r = await pollResults(t.admin, 3, { requestedAt, clock: t.clock });
    expect(r.payload).not.toBeNull();
    expect(t.calls).toHaveLength(1);
    expect(t.clock.sleeps).toEqual([]);
  });

  it("returns a final payload even though as_of (= ended_at) is earlier than refresh_requested_at (review minor)", async () => {
    const t = adminWith([wrap({ as_of: "2026-11-26T00:00:00Z", refresh_requested_at: "2026-11-26T00:05:00Z", is_final: true, payload })]);
    const r = await pollResults(t.admin, 3, { requestedAt: "2026-11-26T00:05:00.000Z", clock: t.clock });
    expect(r.is_final).toBe(true);
    expect(t.calls).toHaveLength(1);
    expect(t.clock.sleeps).toEqual([]);
  });

  it("keeps polling every 10 s while the computation is in flight (as_of older than refresh_requested_at)", async () => {
    const stale = wrap({ as_of: "2026-11-25T23:00:00Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload });
    const done = wrap({ as_of: "2026-11-26T00:00:20Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload });
    const t = adminWith([stale, stale, done]);
    await pollResults(t.admin, 3, { requestedAt, clock: t.clock });
    expect(t.calls).toHaveLength(3);
    expect(t.clock.sleeps).toEqual([10_000, 10_000]);
  });

  it("waits through results: null (row not visible yet)", async () => {
    const t = adminWith([{ results: null }, wrap({ as_of: "2026-11-26T00:00:20Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload })]);
    await pollResults(t.admin, 3, { requestedAt, clock: t.clock });
    expect(t.calls).toHaveLength(2);
  });

  it("fails when last_error_at > as_of for this refresh", async () => {
    const t = adminWith([wrap({ as_of: "2026-11-25T23:00:00Z", last_error_at: "2026-11-26T00:00:30Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload })]);
    await expect(pollResults(t.admin, 3, { requestedAt, clock: t.clock })).rejects.toThrow(/failed to compute/);
  });

  it("ignores an OLD error from a previous refresh while the new one is in flight", async () => {
    const inflight = wrap({
      as_of: "2026-11-24T00:00:00Z",
      last_error_at: "2026-11-25T00:00:00Z",
      refresh_requested_at: "2026-11-26T00:00:01Z",
      payload,
    });
    const done = wrap({ as_of: "2026-11-26T00:00:20Z", last_error_at: "2026-11-25T00:00:00Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload });
    const t = adminWith([inflight, done]);
    const r = await pollResults(t.admin, 3, { requestedAt, clock: t.clock });
    expect(r.as_of).toBe("2026-11-26T00:00:20Z");
  });

  it("times out with ContractError after timeoutSeconds / intervalSeconds + 1 polls", async () => {
    const stale = wrap({ as_of: "2026-11-25T23:00:00Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload });
    const t = adminWith([stale]);
    await expect(pollResults(t.admin, 3, { requestedAt, clock: t.clock, intervalSeconds: 10, timeoutSeconds: 30 })).rejects.toThrow(/Timed out/);
    expect(t.calls).toHaveLength(4);
    expect(t.clock.sleeps).toEqual([10_000, 10_000, 10_000]);
  });

  it("defaults to the contract 10 s / 120 s protocol", async () => {
    const stale = wrap({ as_of: "2026-11-25T23:00:00Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload });
    const t = adminWith([stale]);
    await expect(pollResults(t.admin, 3, { requestedAt, clock: t.clock })).rejects.toBeInstanceOf(ContractError);
    expect(t.calls).toHaveLength(13);
  });

  it("falls back to the caller's requestedAt when the server reports no refresh_requested_at", async () => {
    const t = adminWith([wrap({ as_of: "2026-11-25T00:00:00Z", payload }), wrap({ as_of: "2026-11-26T00:00:20Z", payload })]);
    await pollResults(t.admin, 3, { requestedAt, clock: t.clock });
    expect(t.calls).toHaveLength(2);
  });

  it("errors if as_of is set but the payload is missing", async () => {
    const t = adminWith([wrap({ as_of: "2026-11-26T00:00:20Z", refresh_requested_at: "2026-11-26T00:00:01Z", payload: null })]);
    await expect(pollResults(t.admin, 3, { requestedAt, clock: t.clock })).rejects.toThrow(/no payload/);
  });
});
