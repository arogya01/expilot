import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUDIT_GENESIS_HASH,
  AuditEventSchema,
  CONTROL_VARIANT_KEY,
  CompleteExperimentRequestSchema,
  CooldownError,
  ApprovalError,
  ContractError,
  CreateMvOptionRequestSchema,
  ExpectedDirectionSchema,
  ExperimentStatusSchema,
  FlagsmithResultsSchema,
  MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE,
  MIN_IDENTITIES_PER_ARM_FOR_INFERENCE,
  MetricAggregationSchema,
  MetricDirectionSchema,
  MvOptionTypeSchema,
  PreRegistrationSchema,
  PreregBodySchema,
  RESULTS_REFRESH_COOLDOWN_SECONDS,
  RolloutDecisionSchema,
  SRM_MIN_TOTAL_IDENTITIES,
  VALID_STATUS_TRANSITIONS,
  FeatureValueTypeSchema,
  DecisionSchema,
  canonicalize,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(readFileSync(resolve(here, "../../../docs/contract.json"), "utf8"));

const sha = "a".repeat(64);

function sampleBody(): unknown {
  return {
    schemaVersion: 1,
    experimentKey: "checkout_cta_copy",
    hypothesis: "A clearer CTA lifts checkout completion",
    flagKey: "checkout_cta_copy",
    control: { key: "control", value: { type: "string", value: "Checkout" } },
    variations: [{ key: "buy_now", value: { type: "string", value: "Buy now" }, weight: 50 }],
    primaryMetric: {
      metric: { name: "Checkout completed", aggregation: "occurrence", direction: "up", event: "checkout_completed" },
      expectedDirection: "increase",
    },
    guardrails: [
      {
        metric: { name: "Refund requested", aggregation: "occurrence", direction: "down", event: "refund_requested" },
        expectedDirection: "not_increase",
        tolerance: 0.05,
      },
    ],
    baselineRate: 0.11,
    mde: 0.1,
    sampleSize: { method: "two-proportion-z", alpha: 0.05, power: 0.8, baselineRate: 0.11, mde: 0.1, perArm: 14000, total: 28000 },
    minIdentitiesPerArm: 14000,
    maxIdentitiesPerArm: 28000,
    minDurationHours: 168,
    stoppingRules: {},
  };
}

describe("PreRegistration", () => {
  it("parses a sample body and applies pre-registered defaults", () => {
    const body = PreregBodySchema.parse(sampleBody());
    expect(body.winThreshold).toBe(0.95);
    expect(body.rolloutPercentage).toBe(100);
    expect(body.stoppingRules).toEqual({ srmAlpha: 0.001, guardrailHarmThreshold: 0.95, earlyRollbackAllowed: true, noEarlyShip: true });
  });

  it("parses a full locked file with an amendment", () => {
    const body = PreregBodySchema.parse(sampleBody());
    const file = {
      body,
      lock: { algorithm: "sha256", originalSha256: sha, currentSha256: "b".repeat(64), lockedAt: "2026-11-26T10:00:00Z" },
      amendments: [
        {
          index: 1,
          at: "2026-11-26T11:00:00+00:00",
          by: "arogya",
          reason: "raise min duration",
          changes: [{ path: "minDurationHours", from: 72, to: 168 }],
          previousSha256: sha,
          newSha256: "b".repeat(64),
        },
      ],
    };
    expect(PreRegistrationSchema.parse(file).amendments).toHaveLength(1);
  });

  it.each([
    ["control as treatment key", (b: any) => (b.variations[0].key = "control")],
    ["weights leave no control share", (b: any) => (b.variations[0].weight = 99.99999 + 0.00001)],
    ["min sample below Flagsmith floor", (b: any) => (b.minIdentitiesPerArm = 49)],
    ["max below min", (b: any) => (b.maxIdentitiesPerArm = 10)],
    ["more than 3 guardrails", (b: any) => {
      b.guardrails = ["a", "b", "c", "d"].map((e) => ({ ...b.guardrails[0], metric: { ...b.guardrails[0].metric, event: e } }));
    }],
    ["non-occurrence primary", (b: any) => (b.primaryMetric.metric.aggregation = "mean")],
    ["informational direction", (b: any) => (b.primaryMetric.metric.direction = "informational")],
    ["sampleSize drift from baseline", (b: any) => (b.sampleSize.baselineRate = 0.2)],
    ["duplicate metric events", (b: any) => (b.guardrails[0].metric.event = "checkout_completed")],
  ])("rejects %s", (_name, mutate) => {
    const b = sampleBody() as any;
    mutate(b);
    expect(PreregBodySchema.safeParse(b).success).toBe(false);
  });
});

describe("canonicalize", () => {
  it("is key-order independent, drops undefined, and rejects non-finite numbers", () => {
    expect(canonicalize({ b: 1, a: [2, { d: undefined, c: "x" }] })).toBe('{"a":[2,{"c":"x"}],"b":1}');
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
    expect(() => canonicalize({ a: Number.NaN })).toThrow();
  });
});

describe("FlagsmithResults (contract-exact)", () => {
  const payload = {
    results: {
      as_of: "2026-11-26T10:00:00Z",
      last_error_at: null,
      refresh_requested_at: "2026-11-26T09:59:58Z",
      is_final: false,
      payload: {
        srm_p_value: null,
        metrics: [
          {
            metric_id: 7,
            variants: {
              control: { n: 500, sum: 55.0, sum_squares: 55.0 },
              buy_now: { n: 498, sum: 71.0, sum_squares: 71.0 },
            },
            inference: { buy_now: { lift: 0.29, ci_low: 0.02, ci_high: 0.56, chance_to_win: 0.98 } },
            conversions_timeseries: {
              granularity: "hour",
              points: [{ bucket: "2026-11-26T09:00:00Z", converted_identities: { control: 3 } }],
            },
          },
        ],
        exposures_timeseries: {
          granularity: "hour",
          points: [{ bucket: "2026-11-26T09:00:00Z", new_identities: { control: 40, buy_now: 41 } }],
        },
      },
    },
  };

  it("parses a full payload", () => {
    const r = FlagsmithResultsSchema.parse(payload);
    expect(r.results?.payload?.metrics[0]?.variants.control?.n).toBe(500);
  });

  it("accepts null results, null payload, null inference below the floors and null timeseries", () => {
    expect(FlagsmithResultsSchema.parse({ results: null }).results).toBeNull();
    expect(
      FlagsmithResultsSchema.parse({
        results: { as_of: null, last_error_at: null, refresh_requested_at: "2026-11-26T09:59:58Z", is_final: false, payload: null },
      }).results?.payload,
    ).toBeNull();
    const low = structuredClone(payload) as any;
    low.results.payload.metrics[0].inference = { buy_now: null };
    low.results.payload.metrics[0].conversions_timeseries = null;
    expect(FlagsmithResultsSchema.safeParse(low).success).toBe(true);
  });

  it("rejects a payload missing sum_squares", () => {
    const bad = structuredClone(payload) as any;
    delete bad.results.payload.metrics[0].variants.control.sum_squares;
    expect(FlagsmithResultsSchema.safeParse(bad).success).toBe(false);
  });

  it("matches the shape documented in docs/contract.json", () => {
    const ep = contract.endpoints.find((e: any) => e.id === "experiment.results");
    const doc = ep.response200.results;
    expect(Object.keys(doc.payload.metrics[0]).filter((k) => !k.endsWith("_note")).sort()).toEqual(
      ["conversions_timeseries", "inference", "metric_id", "variants"],
    );
    const sample = Object.keys(payload.results.payload.metrics[0]!).sort();
    expect(sample).toEqual(["conversions_timeseries", "inference", "metric_id", "variants"]);
    expect(Object.keys(doc.payload).sort()).toEqual(["exposures_timeseries", "metrics", "srm_p_value"]);
    const variantDoc = Object.values(doc.payload.metrics[0].variants)[0] as object;
    expect(Object.keys(variantDoc).sort()).toEqual(["n", "sum", "sum_squares"]);
  });
});

describe("contract constants and enums match docs/contract.json", () => {
  it("constants", () => {
    const c = contract.constants;
    expect(RESULTS_REFRESH_COOLDOWN_SECONDS).toBe(c.resultsRefreshCooldownSeconds);
    expect(MIN_IDENTITIES_PER_ARM_FOR_INFERENCE).toBe(c.minIdentitiesPerArmForInference);
    expect(MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE).toBe(c.minConversionsPerArmForInference);
    expect(SRM_MIN_TOTAL_IDENTITIES).toBe(c.srmMinTotalIdentities);
    expect(CONTROL_VARIANT_KEY).toBe(c.controlVariantKey);
  });

  it("enums", () => {
    const e = contract.enums;
    expect([...ExperimentStatusSchema.options].sort()).toEqual([...e.ExperimentStatus.values].sort());
    expect([...RolloutDecisionSchema.options].sort()).toEqual([...e.RolloutDecision.values].sort());
    expect([...MetricAggregationSchema.options].sort()).toEqual([...e.MetricAggregation.values].sort());
    expect([...MetricDirectionSchema.options].sort()).toEqual([...e.MetricDirection.values].sort());
    expect([...ExpectedDirectionSchema.options].sort()).toEqual([...e.ExpectedDirection.values].sort());
    expect([...FeatureValueTypeSchema.options].sort()).toEqual(
      [...e["FeatureValueType (experiment_rollout / future API / complete)"].values].sort(),
    );
    expect([...MvOptionTypeSchema.options].sort()).toEqual([...e["MultivariateOption.type (mv-options endpoint)"].values].sort());
    expect(VALID_STATUS_TRANSITIONS).toEqual(e.validTransitions);
  });
});

describe("request schemas", () => {
  it("complete: rollout_variant required iff variant", () => {
    expect(CompleteExperimentRequestSchema.safeParse({ rollout_decision: "variant", rollout_variant: 101 }).success).toBe(true);
    expect(CompleteExperimentRequestSchema.safeParse({ rollout_decision: "control" }).success).toBe(true);
    expect(CompleteExperimentRequestSchema.safeParse({ rollout_decision: "variant" }).success).toBe(false);
    expect(CompleteExperimentRequestSchema.safeParse({ rollout_decision: "disable", rollout_variant: 1 }).success).toBe(false);
  });

  it("mv option: key is a slug, never control, allocation must be 0", () => {
    const ok = { feature: 11, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 };
    expect(CreateMvOptionRequestSchema.safeParse(ok).success).toBe(true);
    // live-verified on v2.295.2: `feature` is required in the body
    const { feature: _omit, ...noFeature } = ok;
    expect(CreateMvOptionRequestSchema.safeParse(noFeature).success).toBe(false);
    expect(CreateMvOptionRequestSchema.safeParse({ ...ok, key: "control" }).success).toBe(false);
    expect(CreateMvOptionRequestSchema.safeParse({ ...ok, key: "has space" }).success).toBe(false);
    expect(CreateMvOptionRequestSchema.safeParse({ ...ok, default_percentage_allocation: 100 }).success).toBe(false);
  });
});

describe("audit, decision, errors", () => {
  it("parses an audit event", () => {
    expect(
      AuditEventSchema.parse({
        seq: 0,
        ts: "2026-11-26T10:00:00Z",
        experimentKey: "checkout_cta_copy",
        type: "prereg.locked",
        actor: "human",
        data: {},
        prevHash: AUDIT_GENESIS_HASH,
        hash: sha,
      }).seq,
    ).toBe(0);
  });

  it("parses a SHIP decision", () => {
    const d = DecisionSchema.parse({
      kind: "SHIP",
      rule: "PRIMARY_WIN",
      winner: "buy_now",
      allowedCloseKeys: ["buy_now"],
      recommendedRollout: "variant",
      reasons: ["P(beats control) 0.98 >= 0.95"],
      peekingWarning: false,
      likelyCauses: [],
      terminal: true,
      dataLabel: "simulated",
      evaluatedAt: "2026-11-26T10:00:00Z",
    });
    expect(d.kind).toBe("SHIP");
  });

  it("error classes carry their fields", () => {
    const c = new CooldownError(42);
    expect(c.retryAfterSeconds).toBe(42);
    expect(c.code).toBe("COOLDOWN");
    expect(c).toBeInstanceOf(Error);
    expect(new ApprovalError("nonce_reused").reason).toBe("nonce_reused");
    expect(new ContractError("bad", { endpoint: "GET results/" }).endpoint).toBe("GET results/");
  });
});
