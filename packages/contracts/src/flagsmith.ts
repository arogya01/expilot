import { z } from "zod";

/**
 * Contract-exact Flagsmith enums and request/response shapes (docs/flagsmith-contract.md, v2.295.2).
 * Response schemas are LOOSE (unknown extra keys pass through) and mark UNVERIFIED fields optional:
 * never invent fields. Request schemas are strict.
 */

// ---------- enums ----------
export const ExperimentStatusSchema = z.enum(["created", "running", "paused", "completed"]);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

/** created->running; running->paused|completed; paused->running|completed; completed->none. */
export const VALID_STATUS_TRANSITIONS: Readonly<Record<ExperimentStatus, readonly ExperimentStatus[]>> = {
  created: ["running"],
  running: ["paused", "completed"],
  paused: ["running", "completed"],
  completed: [],
};

export const RolloutDecisionSchema = z.enum(["control", "variant", "disable"]);
export type RolloutDecision = z.infer<typeof RolloutDecisionSchema>;

export const MetricAggregationSchema = z.enum(["count", "sum", "mean", "occurrence"]);
export type MetricAggregation = z.infer<typeof MetricAggregationSchema>;

/** Inherent polarity of the metric. `down` flips chance_to_win. */
export const MetricDirectionSchema = z.enum(["up", "down", "informational"]);
export type MetricDirection = z.infer<typeof MetricDirectionSchema>;

/** Per-experiment label on an attached metric. Stored by Flagsmith, used by no statistic. */
export const ExpectedDirectionSchema = z.enum(["increase", "decrease", "not_increase", "not_decrease"]);
export type ExpectedDirection = z.infer<typeof ExpectedDirectionSchema>;

export const WarehouseTypeSchema = z.enum(["flagsmith", "snowflake", "clickhouse", "databricks", "postgres"]);
export type WarehouseType = z.infer<typeof WarehouseTypeSchema>;

export const WarehouseStatusSchema = z.enum(["created", "pending_connection", "connected", "errored"]);
export type WarehouseStatus = z.infer<typeof WarehouseStatusSchema>;

/** Value type vocabulary for experiment_rollout / complete / future API. */
export const FeatureValueTypeSchema = z.enum(["string", "integer", "boolean"]);
export type FeatureValueType = z.infer<typeof FeatureValueTypeSchema>;

/** Value type vocabulary for the mv-options endpoint (different from FeatureValueType!). */
export const MvOptionTypeSchema = z.enum(["unicode", "int", "bool"]);
export type MvOptionType = z.infer<typeof MvOptionTypeSchema>;

// ---------- shared small shapes ----------
export const FeatureValueSchema = z.strictObject({
  type: FeatureValueTypeSchema,
  value: z.union([z.string(), z.number(), z.boolean()]),
});
export type FeatureValue = z.infer<typeof FeatureValueSchema>;

/** Flagsmith timestamps are ISO-ish strings; kept as plain strings (never reparsed for contract checks). */
const Timestamp = z.string();

// ---------- warehouse connections ----------
export const WarehouseConnectionSchema = z.looseObject({
  id: z.number().int(),
  warehouse_type: WarehouseTypeSchema,
  status: WarehouseStatusSchema,
  status_detail: z.string().nullish(),
  name: z.string().nullish(),
  config: z.record(z.string(), z.unknown()).nullish(),
  created_at: Timestamp.optional(),
  total_events_received: z.number().nullish(),
  unique_events_count: z.number().nullish(),
  last_event_received_at: Timestamp.nullish(),
});
export type WarehouseConnection = z.infer<typeof WarehouseConnectionSchema>;

/** Self-hosted create body: the only one ExPilot needs. */
export const CreateWarehouseConnectionRequestSchema = z.strictObject({
  warehouse_type: z.literal("postgres"),
  config: z.strictObject({ source: z.literal("flagsmith_database") }),
});
export type CreateWarehouseConnectionRequest = z.infer<typeof CreateWarehouseConnectionRequestSchema>;

// ---------- features and MV options ----------
export const MultivariateOptionSchema = z.looseObject({
  id: z.number().int(),
  uuid: z.string().optional(),
  type: MvOptionTypeSchema,
  string_value: z.string().nullish(),
  integer_value: z.number().nullish(),
  boolean_value: z.boolean().nullish(),
  default_percentage_allocation: z.number().optional(),
  /** Slug; null for options created without a key (these record no exposures). */
  key: z.string().nullish(),
});
export type MultivariateOption = z.infer<typeof MultivariateOptionSchema>;

/** UNVERIFIED response body of features list/create: only id and name are relied on. */
export const FlagsmithFeatureSchema = z.looseObject({
  id: z.number().int(),
  name: z.string(),
  type: z.string().optional(),
  initial_value: z.string().nullish(),
  default_enabled: z.boolean().optional(),
  multivariate_options: z.array(MultivariateOptionSchema).optional(),
});
export type FlagsmithFeature = z.infer<typeof FlagsmithFeatureSchema>;

export const CreateFeatureRequestSchema = z.strictObject({
  name: z.string().min(1),
  /** The CONTROL value. Never pass multivariate_options here (keys are read-only on this endpoint). */
  initial_value: z.string(),
  default_enabled: z.boolean(),
  description: z.string().optional(),
});
export type CreateFeatureRequest = z.infer<typeof CreateFeatureRequestSchema>;

/** `key` is a slug, unique per feature, and `control` is rejected. ALWAYS send default_percentage_allocation: 0. */
export const CreateMvOptionRequestSchema = z.strictObject({
  /**
   * REQUIRED in the body even though the feature is also in the URL (live-verified on v2.295.2: omitting it returns
   * 400 `{"feature":["This field is required."]}`). It must equal the feature id in the URL.
   */
  feature: z.number().int(),
  type: MvOptionTypeSchema,
  string_value: z.string().optional(),
  integer_value: z.number().int().optional(),
  boolean_value: z.boolean().optional(),
  key: z.string().regex(/^[-a-zA-Z0-9_]+$/).refine((k) => k !== "control", '"control" is a reserved variant key.'),
  default_percentage_allocation: z.literal(0),
});
export type CreateMvOptionRequest = z.infer<typeof CreateMvOptionRequestSchema>;

// ---------- metrics (environment catalogue) ----------
export const MetricDefinitionSchema = z.strictObject({
  version: z.literal(1),
  event: z.string().min(1),
});

export const FlagsmithMetricSchema = z.looseObject({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullish(),
  aggregation: MetricAggregationSchema,
  direction: MetricDirectionSchema,
  definition: MetricDefinitionSchema.loose(),
  experiments: z.array(z.looseObject({ id: z.number().int(), name: z.string(), status: z.string() })).optional(),
  created_at: Timestamp.optional(),
  updated_at: Timestamp.optional(),
});
export type FlagsmithMetric = z.infer<typeof FlagsmithMetricSchema>;

export const CreateMetricRequestSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  aggregation: MetricAggregationSchema,
  direction: MetricDirectionSchema,
  definition: MetricDefinitionSchema,
});
export type CreateMetricRequest = z.infer<typeof CreateMetricRequestSchema>;

/** Paginated envelope used by experiments list and experiment-metrics list. */
export function paginated<T extends z.ZodType>(item: T) {
  return z.looseObject({
    count: z.number().int(),
    next: z.string().nullish(),
    previous: z.string().nullish(),
    results: z.array(item),
  });
}
export type Paginated<T> = { count: number; next?: string | null; previous?: string | null; results: T[] };

// ---------- experiments ----------
export const ExperimentRolloutRequestSchema = z.strictObject({
  enabled: z.boolean(),
  rollout_percentage: z.number().min(0).max(100),
  /** The CONTROL value. */
  feature_state_value: FeatureValueSchema,
  /** Control receives 100 - sum(percentage_allocation). */
  multivariate_feature_state_values: z.array(
    z.strictObject({
      multivariate_feature_option: z.number().int(),
      percentage_allocation: z.number().min(0).max(100),
    }),
  ),
  audience: z
    .strictObject({ match: z.enum(["any", "all"]), segment_ids: z.array(z.number().int()).max(1) })
    .optional(),
});
export type ExperimentRolloutRequest = z.infer<typeof ExperimentRolloutRequestSchema>;

export const AttachMetricRequestSchema = z.strictObject({
  metric: z.number().int(),
  expected_direction: ExpectedDirectionSchema,
});
export type AttachMetricRequest = z.infer<typeof AttachMetricRequestSchema>;

/** `metrics` order is preserved on insert: attach the PRIMARY metric first. */
export const CreateExperimentRequestSchema = z.strictObject({
  feature: z.number().int(),
  name: z.string().min(1),
  hypothesis: z.string().optional(),
  metrics: z.array(AttachMetricRequestSchema).min(1),
  experiment_rollout: ExperimentRolloutRequestSchema,
});
export type CreateExperimentRequest = z.infer<typeof CreateExperimentRequestSchema>;

/** PATCH accepts only these two; sending feature/metrics/experiment_rollout is a 400. */
export const PatchExperimentRequestSchema = z.strictObject({
  name: z.string().min(1).optional(),
  hypothesis: z.string().optional(),
});
export type PatchExperimentRequest = z.infer<typeof PatchExperimentRequestSchema>;

/**
 * complete/ payload. rollout_variant is the MV option INTEGER id (map prereg key -> id via
 * feature.multivariate_options[].key), required iff rollout_decision=variant and forbidden otherwise.
 */
export const CompleteExperimentRequestSchema = z
  .strictObject({
    rollout_decision: RolloutDecisionSchema,
    rollout_variant: z.number().int().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.rollout_decision === "variant" && v.rollout_variant === undefined) {
      ctx.addIssue({ code: "custom", message: "rollout_variant is required when rollout_decision=variant", path: ["rollout_variant"] });
    }
    if (v.rollout_decision !== "variant" && v.rollout_variant !== undefined) {
      ctx.addIssue({ code: "custom", message: "rollout_variant is forbidden unless rollout_decision=variant", path: ["rollout_variant"] });
    }
  });
export type CompleteExperimentRequest = z.infer<typeof CompleteExperimentRequestSchema>;

/** Create/start/pause/complete/list/rollout responses (the "ExperimentList"/write shape). `feature` is an id on create, possibly an object on list. */
export const ExperimentSummarySchema = z.looseObject({
  id: z.number().int(),
  feature: z.union([z.number().int(), z.looseObject({ id: z.number().int(), name: z.string().optional() })]),
  name: z.string(),
  hypothesis: z.string().nullish(),
  status: ExperimentStatusSchema,
  created_at: Timestamp.optional(),
  updated_at: Timestamp.optional(),
  started_at: Timestamp.nullish(),
  ended_at: Timestamp.nullish(),
  rollout_decision: RolloutDecisionSchema.nullish(),
  rollout_variant: z.number().int().nullish(),
});
export type ExperimentSummary = z.infer<typeof ExperimentSummarySchema>;

export const ExperimentMetricAttachmentSchema = z.looseObject({
  /** Attachment id. */
  id: z.number().int(),
  /** Metric id. */
  metric: z.number().int(),
  metric_name: z.string().optional(),
  aggregation: MetricAggregationSchema,
  direction: MetricDirectionSchema,
  expected_direction: ExpectedDirectionSchema,
  created_at: Timestamp.optional(),
});
export type ExperimentMetricAttachment = z.infer<typeof ExperimentMetricAttachmentSchema>;

/** Only the retrieve action returns this (with feature expanded and experiment_rollout). */
export const ExperimentDetailSchema = z.looseObject({
  id: z.number().int(),
  feature: z.looseObject({
    id: z.number().int(),
    name: z.string(),
    type: z.string().optional(),
    initial_value: z.string().nullish(),
    multivariate_options: z.array(MultivariateOptionSchema),
  }),
  name: z.string(),
  hypothesis: z.string().nullish(),
  status: ExperimentStatusSchema,
  metrics: z.array(ExperimentMetricAttachmentSchema),
  experiment_rollout: z
    .looseObject({
      enabled: z.boolean(),
      rollout_percentage: z.number(),
      feature_state_value: FeatureValueSchema.loose(),
      multivariate_feature_state_values: z.array(
        z.looseObject({ multivariate_feature_option: z.number().int(), percentage_allocation: z.number() }),
      ),
      audience: z.looseObject({ match: z.string() }).nullish(),
    })
    .nullable(),
  created_at: Timestamp.optional(),
  updated_at: Timestamp.optional(),
  started_at: Timestamp.nullish(),
  ended_at: Timestamp.nullish(),
  rollout_decision: RolloutDecisionSchema.nullish(),
  rollout_variant: z.number().int().nullish(),
});
export type ExperimentDetail = z.infer<typeof ExperimentDetailSchema>;
