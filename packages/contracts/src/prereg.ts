import { z } from "zod";
import {
  DEFAULT_GUARDRAIL_HARM_THRESHOLD,
  DEFAULT_SRM_ALPHA,
  DEFAULT_WIN_THRESHOLD,
  MAX_GUARDRAILS,
  MIN_IDENTITIES_PER_ARM_FOR_INFERENCE,
} from "./constants.js";
import { ExpectedDirectionSchema, FeatureValueSchema, MetricAggregationSchema, MetricDirectionSchema } from "./flagsmith.js";

const IsoString = z.iso.datetime({ offset: true });
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const Slug = z.string().regex(/^[-a-zA-Z0-9_]+$/);

/**
 * MetricDef: matches the Flagsmith metric catalogue (aggregation + direction + definition.event).
 * There is NO tolerance/guardrail/primary concept in Flagsmith: those live in the prereg below.
 */
export const MetricDefSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  aggregation: MetricAggregationSchema,
  direction: MetricDirectionSchema,
  /** definition.event: case-sensitive event name tracked in code via trackEvent(). */
  event: z.string().min(1),
});
export type MetricDef = z.infer<typeof MetricDefSchema>;

/**
 * v1 decision engine supports occurrence metrics only (Beta-Binomial). Direction must be up|down
 * (informational has no good/bad side). up: higher is better. down: lower is better.
 */
export const OccurrenceMetricDefSchema = MetricDefSchema.extend({
  aggregation: z.literal("occurrence"),
  direction: z.enum(["up", "down"]),
});
export type OccurrenceMetricDef = z.infer<typeof OccurrenceMetricDefSchema>;

export const PrimaryMetricSchema = z.strictObject({
  metric: OccurrenceMetricDefSchema,
  /** Label written to Flagsmith (expected_direction). Informational there. */
  expectedDirection: ExpectedDirectionSchema,
});
export type PrimaryMetric = z.infer<typeof PrimaryMetricSchema>;

/**
 * Guardrail: harm is a RELATIVE change in the metric rate WORSE than `tolerance`, where "worse"
 * follows metric.direction (up: a relative DECREASE; down: a relative INCREASE).
 * E.g. direction=up, tolerance=0.02: harm = treatmentRate < controlRate * (1 - 0.02).
 * pHarm = P(harm) under the Beta posteriors. pHarm >= stoppingRules.guardrailHarmThreshold => ROLL_BACK.
 */
export const GuardrailSchema = z.strictObject({
  metric: OccurrenceMetricDefSchema,
  expectedDirection: ExpectedDirectionSchema,
  /** Non-negative relative tolerance (0.02 = 2% relative degradation tolerated). */
  tolerance: z.number().min(0).max(1),
});
export type Guardrail = z.infer<typeof GuardrailSchema>;

export const VariationSchema = z.strictObject({
  /** Slug, unique, never "control" for treatments. Used as the MV option key and in code. */
  key: Slug,
  label: z.string().optional(),
  value: FeatureValueSchema,
  /** Percent of experiment traffic (inside the rollout percentage). Control gets 100 - sum(weights). */
  weight: z.number().gt(0).lt(100),
});
export type Variation = z.infer<typeof VariationSchema>;

export const ControlSchema = z.strictObject({
  key: z.literal("control"),
  label: z.string().optional(),
  /** The control value == flag initial_value / experiment_rollout.feature_state_value. */
  value: FeatureValueSchema,
});
export type Control = z.infer<typeof ControlSchema>;

/** Computed deterministically by @expilot/stats, never by the LLM. */
export const SampleSizePlanSchema = z.strictObject({
  method: z.literal("two-proportion-z"),
  /** Two-sided significance level used for the plan. */
  alpha: z.number().gt(0).lt(1),
  power: z.number().gt(0).lt(1),
  baselineRate: z.number().gt(0).lt(1),
  /** Relative MDE. */
  mde: z.number().gt(0),
  perArm: z.number().int().positive(),
  total: z.number().int().positive(),
});
export type SampleSizePlan = z.infer<typeof SampleSizePlanSchema>;

export const StoppingRulesSchema = z.strictObject({
  /** SRM p below this => INVALID (only evaluated at >= 100 total identities). */
  srmAlpha: z.number().gt(0).lt(1).default(DEFAULT_SRM_ALPHA),
  /** P(harm beyond tolerance) at/above this => ROLL_BACK, even before min sample. */
  guardrailHarmThreshold: z.number().gt(0.5).lt(1).default(DEFAULT_GUARDRAIL_HARM_THRESHOLD),
  /** Always true in v1 (documented so the rule is pre-registered, not implicit). */
  earlyRollbackAllowed: z.literal(true).default(true),
  /** Always true in v1: SHIP never fires before min sample and min duration. */
  noEarlyShip: z.literal(true).default(true),
});
export type StoppingRules = z.infer<typeof StoppingRulesSchema>;

/** The immutable body that is hashed and locked. Everything the decision rules read lives here. */
export const PreregBodySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    /** Experiment key == feature flag name == experiments/<key>/ directory. Slug. */
    experimentKey: Slug,
    hypothesis: z.string().min(1),
    flagKey: Slug,
    control: ControlSchema,
    /** Treatments (>= 1). */
    variations: z.array(VariationSchema).min(1),
    /** Attached to Flagsmith FIRST (dashboard graphs metrics[0] only). */
    primaryMetric: PrimaryMetricSchema,
    guardrails: z.array(GuardrailSchema).max(MAX_GUARDRAILS),
    /** Baseline occurrence rate of the primary metric under control, in (0,1). */
    baselineRate: z.number().gt(0).lt(1),
    /** Relative minimum detectable effect, e.g. 0.1 = +10%. */
    mde: z.number().gt(0),
    /** P(variant beats control) needed to SHIP. */
    winThreshold: z.number().gt(0.5).lt(1).default(DEFAULT_WIN_THRESHOLD),
    sampleSize: SampleSizePlanSchema,
    /** >= 50 (the Flagsmith inference floor). Usually max(sampleSize.perArm, 50). */
    minIdentitiesPerArm: z.number().int().min(MIN_IDENTITIES_PER_ARM_FOR_INFERENCE),
    /** Reaching this per arm with no winner => INCONCLUSIVE. Must be >= minIdentitiesPerArm. */
    maxIdentitiesPerArm: z.number().int().positive(),
    /** Hours since started_at before SHIP is allowed. 0 disables the duration gate. */
    minDurationHours: z.number().min(0),
    stoppingRules: StoppingRulesSchema,
    /** experiment_rollout.rollout_percentage (1-100). */
    rolloutPercentage: z.number().gt(0).max(100).default(100),
    /** Why ExPilot chose these numbers (LLM or template). Part of the locked body, so it is auditable. */
    rationale: z.string().optional(),
  })
  .superRefine((p, ctx) => {
    const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
    const keys = p.variations.map((v) => v.key);
    if (new Set(keys).size !== keys.length) issue("variation keys must be unique", ["variations"]);
    if (keys.includes("control")) issue('"control" is reserved for the control arm', ["variations"]);
    const total = p.variations.reduce((s, v) => s + v.weight, 0);
    if (total >= 100) issue("sum of treatment weights must be < 100 so control keeps a share", ["variations"]);
    if (p.maxIdentitiesPerArm < p.minIdentitiesPerArm) issue("maxIdentitiesPerArm must be >= minIdentitiesPerArm", ["maxIdentitiesPerArm"]);
    const events = [p.primaryMetric.metric.event, ...p.guardrails.map((g) => g.metric.event)];
    if (new Set(events).size !== events.length) issue("primary and guardrail metrics must use distinct events", ["guardrails"]);
    if (p.sampleSize.baselineRate !== p.baselineRate || p.sampleSize.mde !== p.mde) {
      issue("sampleSize must be computed from the same baselineRate and mde", ["sampleSize"]);
    }
  });
export type PreregBody = z.infer<typeof PreregBodySchema>;

/** Lock: sha256 hex of canonicalize(body) (see canonicalize in ./canonical.ts). */
export const PreregLockSchema = z.strictObject({
  algorithm: z.literal("sha256"),
  /** Hash at lock time. Never changes. */
  originalSha256: Sha256Hex,
  /** Hash of the CURRENT body. Equals originalSha256 iff there are no amendments. Approvals bind to this value. */
  currentSha256: Sha256Hex,
  lockedAt: IsoString,
});
export type PreregLock = z.infer<typeof PreregLockSchema>;

export const AmendmentChangeSchema = z.strictObject({
  /** JSON path into the body, e.g. "minDurationHours" or "guardrails.0.tolerance". */
  path: z.string(),
  from: z.unknown(),
  to: z.unknown(),
});

/** Edits after locking are amendments: appended here AND to the audit log. Never silent. */
export const AmendmentSchema = z.strictObject({
  /** 1-based, contiguous. */
  index: z.number().int().positive(),
  at: IsoString,
  by: z.string().min(1),
  reason: z.string().min(1),
  changes: z.array(AmendmentChangeSchema).min(1),
  previousSha256: Sha256Hex,
  newSha256: Sha256Hex,
});
export type Amendment = z.infer<typeof AmendmentSchema>;
export type AmendmentChange = z.infer<typeof AmendmentChangeSchema>;

/** The file experiments/<key>/prereg.json. */
export const PreRegistrationSchema = z.strictObject({
  body: PreregBodySchema,
  lock: PreregLockSchema,
  amendments: z.array(AmendmentSchema),
});
export type PreRegistration = z.infer<typeof PreRegistrationSchema>;

/** What the drafter returns before locking (no lock, no amendments). */
export const PreregDraftSchema = z.strictObject({
  body: PreregBodySchema,
  /** Existing trackEvent names the drafter grounded the metrics in. */
  groundedEvents: z.array(z.string()),
  /** Drafter notes the human should read before locking. */
  notes: z.array(z.string()),
  source: z.enum(["llm", "mock"]),
});
export type PreregDraft = z.infer<typeof PreregDraftSchema>;

/** Treatment traffic shares (fractions of experiment traffic). Control is the remainder. Used for SRM expectations. */
export type ArmShares = Readonly<Record<string, number>>;
