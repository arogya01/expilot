import { z } from "zod";
import { MetricAggregationSchema, MetricDirectionSchema } from "./flagsmith.js";

/**
 * GET experiments/{id}/results/ exactly as Flagsmith returns it (contract section 5.4),
 * then NormalizedResults, the shape every ExPilot component downstream consumes.
 */

const Timestamp = z.string();

export const FlagsmithVariantCountsSchema = z.looseObject({
  /** Identities in the arm (quarantined identities excluded). */
  n: z.number(),
  /** occurrence: converted identities; count: event count; sum: total value. */
  sum: z.number(),
  sum_squares: z.number(),
});
export type FlagsmithVariantCounts = z.infer<typeof FlagsmithVariantCountsSchema>;

/** One entry per TREATMENT (never control). Already direction-adjusted. Null below the inference floors. */
export const FlagsmithInferenceSchema = z.looseObject({
  lift: z.number(),
  ci_low: z.number(),
  ci_high: z.number(),
  chance_to_win: z.number(),
});
export type FlagsmithInference = z.infer<typeof FlagsmithInferenceSchema>;

const TimeseriesGranularity = z.string();

export const FlagsmithMetricResultSchema = z.looseObject({
  metric_id: z.number().int(),
  /** Keyed by variant key, includes `control`. */
  variants: z.record(z.string(), FlagsmithVariantCountsSchema),
  inference: z.record(z.string(), FlagsmithInferenceSchema.nullable()).nullish(),
  /** Null for non-occurrence metrics. */
  conversions_timeseries: z
    .looseObject({
      granularity: TimeseriesGranularity,
      points: z.array(z.looseObject({ bucket: z.string(), converted_identities: z.record(z.string(), z.number()) })),
    })
    .nullish(),
});
export type FlagsmithMetricResult = z.infer<typeof FlagsmithMetricResultSchema>;

export const FlagsmithResultsPayloadSchema = z.looseObject({
  /** Expected to be null for every API/UI-created experiment (contract 7.3). ExPilot's own SRM is authoritative. */
  srm_p_value: z.number().nullish(),
  /** Order not guaranteed: map by metric_id. */
  metrics: z.array(FlagsmithMetricResultSchema),
  exposures_timeseries: z
    .looseObject({
      granularity: TimeseriesGranularity,
      points: z.array(z.looseObject({ bucket: z.string(), new_identities: z.record(z.string(), z.number()) })),
    })
    .nullish(),
});
export type FlagsmithResultsPayload = z.infer<typeof FlagsmithResultsPayloadSchema>;

export const FlagsmithResultsObjectSchema = z.looseObject({
  /** Null until the first computation finishes. */
  as_of: Timestamp.nullish(),
  last_error_at: Timestamp.nullish(),
  refresh_requested_at: Timestamp.nullish(),
  is_final: z.boolean(),
  /** Null before the first computation finishes. */
  payload: FlagsmithResultsPayloadSchema.nullable(),
});
export type FlagsmithResultsObject = z.infer<typeof FlagsmithResultsObjectSchema>;

/** Body of GET results/: `results` is null if nobody ever requested a refresh. */
export const FlagsmithResultsSchema = z.looseObject({
  results: FlagsmithResultsObjectSchema.nullable(),
});
export type FlagsmithResults = z.infer<typeof FlagsmithResultsSchema>;

// ---------------------------------------------------------------------------
// Normalized results
// ---------------------------------------------------------------------------

/** 'simulated' as soon as any simulation run is recorded in ExperimentState (conservative taint); otherwise 'live'. */
export const DataLabelSchema = z.enum(["live", "simulated"]);
export type DataLabel = z.infer<typeof DataLabelSchema>;

export const NormalizedArmSchema = z.strictObject({
  variantKey: z.string(),
  isControl: z.boolean(),
  /** n */
  identities: z.number().int().nonnegative(),
  /** Raw Flagsmith sum. */
  sum: z.number(),
  sumSquares: z.number(),
  /** occurrence only: converted identities (== sum, rounded). null for other aggregations. */
  conversions: z.number().int().nonnegative().nullable(),
  /** occurrence: conversions/identities. Others: sum/identities. null when identities == 0. */
  mean: z.number().nullable(),
});
export type NormalizedArm = z.infer<typeof NormalizedArmSchema>;

export const NormalizedMetricSchema = z.strictObject({
  metricId: z.number().int(),
  metricName: z.string(),
  event: z.string(),
  aggregation: MetricAggregationSchema,
  direction: MetricDirectionSchema,
  /** Control first, then treatments in prereg order. Always contains every prereg arm (zero counts if Flagsmith omitted it). */
  arms: z.array(NormalizedArmSchema),
  /** Flagsmith's own inference by treatment variant key; null where Flagsmith hid it. Used only for the cross-check. */
  flagsmithInference: z.record(z.string(), FlagsmithInferenceSchema.nullable()),
});
export type NormalizedMetric = z.infer<typeof NormalizedMetricSchema>;

export const NormalizedResultsSchema = z.strictObject({
  experimentKey: z.string(),
  experimentId: z.number().int(),
  fetchedAt: z.string(),
  asOf: z.string().nullable(),
  refreshRequestedAt: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  isFinal: z.boolean(),
  dataLabel: DataLabelSchema,
  /** Exposed identities per arm, taken from the primary metric's arms. */
  identitiesByArm: z.record(z.string(), z.number().int().nonnegative()),
  totalIdentities: z.number().int().nonnegative(),
  /** Flagsmith's SRM p-value (usually null). Informational only. */
  flagsmithSrmPValue: z.number().nullable(),
  /** Primary metric first (the prereg primary), then guardrails in prereg order. Metrics Flagsmith did not return are omitted. */
  metrics: z.array(NormalizedMetricSchema),
});
export type NormalizedResults = z.infer<typeof NormalizedResultsSchema>;
