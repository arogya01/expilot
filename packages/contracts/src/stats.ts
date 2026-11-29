import { z } from "zod";
import { DataLabelSchema, type NormalizedResults } from "./results.js";
import { MetricDirectionSchema, RolloutDecisionSchema } from "./flagsmith.js";
import type { PreregBody, SampleSizePlan } from "./prereg.js";

const IsoString = z.string();
const Prob = z.number().min(0).max(1);

/**
 * StatsReport: everything @expilot/stats computes from NormalizedResults + PreregBody.
 * Method: independent Beta-Binomial (occurrence metrics). Flagsmith's own numbers appear ONLY in `crossCheck`.
 * "Inference visibility" mirrors Flagsmith: inference is hidden unless every arm has >= 50 identities and
 * (occurrence) >= 5 conversions. While hidden: `comparisons` is [] and arm.pBest is null (posteriors still shown).
 */

export const PosteriorSchema = z.strictObject({
  /** Beta(alpha, beta) with prior Beta(1,1): alpha = 1 + conversions, beta = 1 + identities - conversions. */
  alpha: z.number().positive(),
  beta: z.number().positive(),
  mean: Prob,
  ci95Low: Prob,
  ci95High: Prob,
});
export type Posterior = z.infer<typeof PosteriorSchema>;

export const ArmPosteriorSchema = z.strictObject({
  variantKey: z.string(),
  isControl: z.boolean(),
  identities: z.number().int().nonnegative(),
  conversions: z.number().int().nonnegative(),
  /** conversions / identities; null if identities == 0. */
  rate: Prob.nullable(),
  posterior: PosteriorSchema,
  /** P(this arm is best of ALL arms), direction-adjusted. Null while inference is hidden. */
  pBest: Prob.nullable(),
});
export type ArmPosterior = z.infer<typeof ArmPosteriorSchema>;

export const InferenceVisibilitySchema = z.strictObject({
  visible: z.boolean(),
  /** e.g. "control has 31 identities (< 50)". Null when visible. */
  hiddenReason: z.string().nullable(),
});
export type InferenceVisibility = z.infer<typeof InferenceVisibilitySchema>;

export const LiftIntervalSchema = z.strictObject({
  /** Relative lift (p_treatment - p_control) / p_control. NOT direction-adjusted: sign is the raw change. */
  median: z.number(),
  mean: z.number(),
  ci95Low: z.number(),
  ci95High: z.number(),
});
export type LiftInterval = z.infer<typeof LiftIntervalSchema>;

export const ExpectedLossSchema = z.strictObject({
  /** Expected loss, in absolute rate points (direction-adjusted, >= 0), if we ship this variant and control was better. */
  ifShipVariant: z.number().nonnegative(),
  /** Expected loss if we keep control and the variant was better. */
  ifKeepControl: z.number().nonnegative(),
});
export type ExpectedLoss = z.infer<typeof ExpectedLossSchema>;

export const PrimaryComparisonSchema = z.strictObject({
  variantKey: z.string(),
  /** P(treatment better than control) in the metric's good direction (direction=down: P(rate lower)). Pairwise. */
  pBeatsControl: Prob,
  relativeLift: LiftIntervalSchema,
  expectedLoss: ExpectedLossSchema,
});
export type PrimaryComparison = z.infer<typeof PrimaryComparisonSchema>;

export const PrimaryReportSchema = z.strictObject({
  metricName: z.string(),
  event: z.string(),
  direction: MetricDirectionSchema,
  arms: z.array(ArmPosteriorSchema),
  inference: InferenceVisibilitySchema,
  comparisons: z.array(PrimaryComparisonSchema),
});
export type PrimaryReport = z.infer<typeof PrimaryReportSchema>;

export const GuardrailComparisonSchema = z.strictObject({
  variantKey: z.string(),
  /** P(relative change worse than tolerance) per Guardrail docs in prereg.ts. */
  pHarm: Prob,
  /** Relative change of the guardrail rate, treatment vs control (raw sign). */
  relativeChange: LiftIntervalSchema,
  /** pHarm >= prereg.stoppingRules.guardrailHarmThreshold. */
  breached: z.boolean(),
});
export type GuardrailComparison = z.infer<typeof GuardrailComparisonSchema>;

export const GuardrailReportSchema = z.strictObject({
  metricName: z.string(),
  event: z.string(),
  direction: MetricDirectionSchema,
  tolerance: z.number().min(0),
  arms: z.array(ArmPosteriorSchema),
  inference: InferenceVisibilitySchema,
  comparisons: z.array(GuardrailComparisonSchema),
  /** Any comparison breached. */
  breached: z.boolean(),
});
export type GuardrailReport = z.infer<typeof GuardrailReportSchema>;

export const SrmReportSchema = z.strictObject({
  /** False when total identities < 100 (SRM not meaningful) or Flagsmith returned no counts. */
  evaluated: z.boolean(),
  minTotalIdentities: z.number().int(),
  observed: z.record(z.string(), z.number()),
  /** Pre-registered shares over ALL arms (control = remainder), summing to 1. */
  expectedShares: z.record(z.string(), Prob),
  chiSquare: z.number().nonnegative().nullable(),
  degreesOfFreedom: z.number().int().nonnegative(),
  pValue: Prob.nullable(),
  /** pValue < prereg.stoppingRules.srmAlpha. */
  flagged: z.boolean(),
  alpha: z.number(),
});
export type SrmReport = z.infer<typeof SrmReportSchema>;

export const ArmSampleProgressSchema = z.strictObject({
  variantKey: z.string(),
  identities: z.number().int().nonnegative(),
  conversions: z.number().int().nonnegative(),
  /** identities / minIdentitiesPerArm, capped at 1. */
  fractionOfMin: z.number().min(0).max(1),
});

export const SampleProgressSchema = z.strictObject({
  minIdentitiesPerArm: z.number().int(),
  maxIdentitiesPerArm: z.number().int(),
  minDurationHours: z.number(),
  /** Hours since started_at, null if not started. */
  elapsedHours: z.number().nullable(),
  arms: z.array(ArmSampleProgressSchema),
  /** Every arm >= minIdentitiesPerArm. */
  minSampleReached: z.boolean(),
  minDurationReached: z.boolean(),
  /** Every arm >= maxIdentitiesPerArm. */
  maxSampleReached: z.boolean(),
  /** min over arms of fractionOfMin, in [0,1]. */
  progress: z.number().min(0).max(1),
});
export type SampleProgress = z.infer<typeof SampleProgressSchema>;

/**
 * Cross-check versus Flagsmith. Flagsmith uses a normal approximation, pairwise vs control, direction-adjusted:
 * its chance_to_win is comparable with our pBeatsControl, NOT with pBest. A gap is a warning, never "Flagsmith is wrong".
 */
export const CrossCheckRowSchema = z.strictObject({
  metricName: z.string(),
  variantKey: z.string(),
  expilotPBeatsControl: Prob,
  flagsmithChanceToWin: Prob.nullable(),
  /** |expilot - flagsmith|; null when Flagsmith hid inference. */
  absDiff: z.number().nonnegative().nullable(),
  flagsmithLift: z.number().nullable(),
  expilotMedianLift: z.number(),
  note: z.string().nullable(),
});
export type CrossCheckRow = z.infer<typeof CrossCheckRowSchema>;

export const CrossCheckSchema = z.strictObject({
  status: z.enum(["agree", "minor_disagreement", "disagree", "unavailable"]),
  /** Default tolerance on |P difference| (builders: 0.05 minor, 0.15 disagree) recorded here for display. */
  minorTolerance: z.number(),
  disagreeTolerance: z.number(),
  rows: z.array(CrossCheckRowSchema),
  notes: z.array(z.string()),
});
export type CrossCheck = z.infer<typeof CrossCheckSchema>;

export const StatsReportSchema = z.strictObject({
  experimentKey: z.string(),
  computedAt: IsoString,
  /** Flagsmith as_of of the underlying results. */
  asOf: z.string().nullable(),
  dataLabel: DataLabelSchema,
  method: z.literal("beta-binomial"),
  /** Seed used for any Monte Carlo (deterministic). */
  seed: z.number().int(),
  primary: PrimaryReportSchema,
  guardrails: z.array(GuardrailReportSchema),
  srm: SrmReportSchema,
  sample: SampleProgressSchema,
  crossCheck: CrossCheckSchema,
});
export type StatsReport = z.infer<typeof StatsReportSchema>;

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export const DecisionKindSchema = z.enum(["INVALID", "ROLL_BACK", "KEEP_RUNNING", "SHIP", "INCONCLUSIVE"]);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

/**
 * Rule that fired. Precedence (first match wins):
 *  1 SRM_FAILED                   -> INVALID        (SRM evaluated and p < srmAlpha)
 *  2 GUARDRAIL_HARM               -> ROLL_BACK      (any guardrail pHarm >= threshold, even before min sample)
 *  3 BELOW_MIN_SAMPLE             -> KEEP_RUNNING   (peeking warning)
 *  3 BELOW_MIN_DURATION           -> KEEP_RUNNING   (peeking warning; checked together with 3)
 *  4 PRIMARY_WIN                  -> SHIP <variant> (best qualifying variant: pBeatsControl >= winThreshold)
 *  5 MAX_SAMPLE_NO_WINNER         -> INCONCLUSIVE   (max sample reached, no winner; keep control)
 *  6 NO_WINNER_YET                -> KEEP_RUNNING   (min sample/duration met, no winner, below max)
 *  - STALE_RESULTS                -> KEEP_RUNNING   (set by the readout service, NOT by decide(): the Flagsmith payload is
 *                                    older than a pending refresh, so no terminal decision may be drawn from it)
 *
 * Rule 4 detail: a variant qualifies when P(beats control) >= required, and with two or more treatments ALSO P(best of all
 * arms) >= required. required = winThreshold at the maximum sample and a stricter value before it (sequential-look
 * protection, see @expilot/stats requiredWinProbability). A SHIP is never issued while a guardrail cannot be assessed.
 */
export const DecisionRuleSchema = z.enum([
  "SRM_FAILED",
  "GUARDRAIL_HARM",
  "BELOW_MIN_SAMPLE",
  "BELOW_MIN_DURATION",
  "PRIMARY_WIN",
  "MAX_SAMPLE_NO_WINNER",
  "NO_WINNER_YET",
  "STALE_RESULTS",
]);
export type DecisionRule = z.infer<typeof DecisionRuleSchema>;

export const DecisionSchema = z.strictObject({
  kind: DecisionKindSchema,
  rule: DecisionRuleSchema,
  /** SHIP: the winning variation key. Others: null. */
  winner: z.string().nullable(),
  /** Variation keys a human may type at Gate 2 WITHOUT --override. SHIP: [winner]. ROLL_BACK/INVALID/INCONCLUSIVE: ["control"]. KEEP_RUNNING: [] (close needs override). */
  allowedCloseKeys: z.array(z.string()),
  /** What complete/ should send for the allowed choice (control|variant|disable); variant needs option-id mapping. */
  recommendedRollout: RolloutDecisionSchema.nullable(),
  /** Human-readable reasons, each a fact from the report (no invented numbers). */
  reasons: z.array(z.string()).min(1),
  /** True for KEEP_RUNNING and any non-terminal read: do not decide on early looks. */
  peekingWarning: z.boolean(),
  /** INVALID only: likely causes to investigate. */
  likelyCauses: z.array(z.string()),
  /** True for SHIP | ROLL_BACK | INVALID | INCONCLUSIVE: watch loop stops here. */
  terminal: z.boolean(),
  dataLabel: DataLabelSchema,
  evaluatedAt: IsoString,
});
export type Decision = z.infer<typeof DecisionSchema>;

// ---------------------------------------------------------------------------
// Pure interfaces implemented by @expilot/stats
// ---------------------------------------------------------------------------

export interface SampleSizeInput {
  baselineRate: number;
  /** Relative MDE. */
  mde: number;
  /** Default 0.05, two-sided. */
  alpha?: number;
  /** Default 0.8. */
  power?: number;
  /** Treatment arms (for multiple-arm total). Default 1. */
  treatmentArms?: number;
  /** Direction of the pre-registered primary effect. "down" plans for p2 = baseline * (1 - mde). Default "up". */
  direction?: "up" | "down";
}

export interface ComputeReportInput {
  prereg: PreregBody;
  results: NormalizedResults;
  /** Flagsmith started_at, or null if unknown / not started. */
  startedAt: string | null;
  now: Date;
  /** Deterministic Monte Carlo seed (default 1). */
  seed?: number;
}

export interface StatsEngine {
  /** Deterministic sample-size plan (two-proportion z). */
  sampleSize(input: SampleSizeInput): SampleSizePlan;
  /** Beta-Binomial report + SRM + guardrails + cross-check. Pure and deterministic for a given seed. */
  computeReport(input: ComputeReportInput): StatsReport;
}

export interface DecisionEngine {
  /** Apply the pre-registered rules in the documented precedence. Pure. */
  decide(prereg: PreregBody, report: StatsReport, now: Date): Decision;
}
