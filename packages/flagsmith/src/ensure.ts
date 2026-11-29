import {
  ContractError,
  VALUE_TYPE_TO_MV_OPTION_TYPE,
  type CreateExperimentRequest,
  type ExperimentDetail,
  type ExpectedDirection,
  type ExperimentSummary,
  type FeatureValueType,
  type FlagsmithAdmin,
  type FlagsmithFeature,
  type FlagsmithMetric,
  type MultivariateOption,
  type PreregBody,
} from "@expilot/contracts";
import { mvOptionRequestFor, mvOptionValue, valueAsString, valuesEqual } from "./values.js";
import type { ApprovalFor } from "./warehouse.js";

export type { ApprovalFor } from "./warehouse.js";

/**
 * An existing Flagsmith object does not match the pre-registration. Never "fixed" silently: the caller
 * (and the human) must resolve it. `mismatches` lists every difference found.
 */
export class SetupMismatchError extends ContractError {
  readonly mismatches: string[];
  constructor(what: string, mismatches: string[]) {
    super(`${what} does not match the pre-registration: ${mismatches.join("; ")}`, { details: mismatches });
    this.mismatches = mismatches;
  }
}

const PERCENT_EPSILON = 1e-6;
const close = (a: number, b: number): boolean => Math.abs(a - b) <= PERCENT_EPSILON;

// ---------------------------------------------------------------------------
// feature
// ---------------------------------------------------------------------------

export function featureMismatches(feature: FlagsmithFeature, body: PreregBody): string[] {
  const out: string[] = [];
  if (feature.name !== body.flagKey) out.push(`feature name is "${feature.name}", expected "${body.flagKey}"`);
  // initial_value is the CONTROL value. Absent (unverified field) means "cannot check", null means empty.
  if (feature.initial_value !== undefined) {
    const expected = body.control.value;
    if (!valuesEqual(expected.type, feature.initial_value ?? "", valueAsString(expected.value))) {
      out.push(`feature initial_value (control) is ${JSON.stringify(feature.initial_value)}, expected ${JSON.stringify(valueAsString(expected.value))}`);
    }
  }
  return out;
}

export async function ensureFeature(
  admin: FlagsmithAdmin,
  body: PreregBody,
  approvalFor: ApprovalFor,
): Promise<{ feature: FlagsmithFeature; created: boolean }> {
  const existing = await admin.findFeature(body.flagKey);
  if (existing) {
    const bad = featureMismatches(existing, body);
    if (bad.length > 0) throw new SetupMismatchError(`Existing feature "${body.flagKey}"`, bad);
    return { feature: existing, created: false };
  }
  const feature = await admin.createFeature(
    {
      name: body.flagKey,
      initial_value: valueAsString(body.control.value.value),
      default_enabled: true,
      description: `ExPilot experiment ${body.experimentKey}`,
    },
    approvalFor("feature.create"),
  );
  return { feature, created: true };
}

// ---------------------------------------------------------------------------
// MV options
// ---------------------------------------------------------------------------

export interface EnsureMvOptionsResult {
  /** Prereg variation key -> MV option integer id (what complete/ and the rollout need). */
  idsByKey: Record<string, number>;
  options: MultivariateOption[];
  createdKeys: string[];
}

export function mvOptionMismatches(options: readonly MultivariateOption[], body: PreregBody): string[] {
  const out: string[] = [];
  const wanted = new Map(body.variations.map((v) => [v.key, v]));
  const seen = new Set<string>();
  for (const o of options) {
    if (o.key === null || o.key === undefined) {
      out.push(`MV option ${o.id} has no key (unkeyed options record no exposures)`);
      continue;
    }
    const v = wanted.get(o.key);
    if (!v) {
      out.push(`MV option "${o.key}" (id ${o.id}) is not in the pre-registration`);
      continue;
    }
    if (seen.has(o.key)) out.push(`MV option key "${o.key}" appears more than once`);
    seen.add(o.key);
    const expectedType = VALUE_TYPE_TO_MV_OPTION_TYPE[v.value.type];
    if (o.type !== expectedType) out.push(`MV option "${o.key}" has type ${o.type}, expected ${expectedType}`);
    else if (!valuesEqual(v.value.type, mvOptionValue(o), v.value.value)) {
      out.push(`MV option "${o.key}" has value ${JSON.stringify(mvOptionValue(o))}, expected ${JSON.stringify(v.value.value)}`);
    }
    if (o.default_percentage_allocation !== undefined && o.default_percentage_allocation !== 0) {
      out.push(`MV option "${o.key}" has default_percentage_allocation ${o.default_percentage_allocation}, expected 0`);
    }
  }
  return out;
}

export async function ensureMvOptions(
  admin: FlagsmithAdmin,
  featureId: number,
  body: PreregBody,
  approvalFor: ApprovalFor,
): Promise<EnsureMvOptionsResult> {
  const existing = await admin.listMvOptions(featureId);
  const bad = mvOptionMismatches(existing, body);
  if (bad.length > 0) throw new SetupMismatchError(`Existing MV options of feature ${featureId}`, bad);
  const byKey = new Map<string, MultivariateOption>();
  for (const o of existing) if (o.key) byKey.set(o.key, o);
  const createdKeys: string[] = [];
  for (const v of body.variations) {
    if (byKey.has(v.key)) continue;
    const created = await admin.createMvOption(featureId, mvOptionRequestFor(v, featureId), approvalFor("mv_option.create"));
    byKey.set(v.key, created);
    createdKeys.push(v.key);
  }
  const options: MultivariateOption[] = [];
  const idsByKey: Record<string, number> = {};
  for (const v of body.variations) {
    const o = byKey.get(v.key);
    if (!o) throw new ContractError(`MV option "${v.key}" missing after ensure`);
    options.push(o);
    idsByKey[v.key] = o.id;
  }
  return { idsByKey, options, createdKeys };
}

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------

export interface MetricSpec {
  role: "primary" | "guardrail";
  name: string;
  event: string;
  aggregation: "occurrence";
  direction: "up" | "down";
  description?: string;
  expectedDirection: ExpectedDirection;
}

/** Primary first (the dashboard graphs metrics[0] only), then guardrails in prereg order. */
export function metricSpecs(body: PreregBody): MetricSpec[] {
  const spec = (role: MetricSpec["role"], m: PreregBody["primaryMetric"]["metric"], expectedDirection: ExpectedDirection): MetricSpec => ({
    role,
    name: m.name,
    event: m.event,
    aggregation: m.aggregation,
    direction: m.direction,
    ...(m.description === undefined ? {} : { description: m.description }),
    expectedDirection,
  });
  return [
    spec("primary", body.primaryMetric.metric, body.primaryMetric.expectedDirection),
    ...body.guardrails.map((g) => spec("guardrail", g.metric, g.expectedDirection)),
  ];
}

export interface EnsuredMetric {
  spec: MetricSpec;
  metric: FlagsmithMetric;
  created: boolean;
}

export function metricMismatches(metric: FlagsmithMetric, spec: MetricSpec): string[] {
  const out: string[] = [];
  if (metric.aggregation !== spec.aggregation) out.push(`metric "${spec.name}" aggregation is ${metric.aggregation}, expected ${spec.aggregation}`);
  if (metric.direction !== spec.direction) out.push(`metric "${spec.name}" direction is ${metric.direction}, expected ${spec.direction}`);
  if (metric.definition.event !== spec.event) out.push(`metric "${spec.name}" event is "${metric.definition.event}", expected "${spec.event}"`);
  return out;
}

export async function ensureMetrics(admin: FlagsmithAdmin, body: PreregBody, approvalFor: ApprovalFor): Promise<EnsuredMetric[]> {
  const specs = metricSpecs(body);
  const names = specs.map((s) => s.name);
  if (new Set(names).size !== names.length) {
    throw new SetupMismatchError("Pre-registered metrics", ["metric names must be unique (a metric cannot be attached twice)"]);
  }
  // Verify everything that already exists BEFORE creating anything, so a mismatch leaves no partial writes.
  const found: (FlagsmithMetric | null)[] = [];
  const bad: string[] = [];
  for (const spec of specs) {
    const m = await admin.findMetricByName(spec.name);
    found.push(m);
    if (m) bad.push(...metricMismatches(m, spec));
  }
  if (bad.length > 0) throw new SetupMismatchError("Existing metrics", bad);
  const out: EnsuredMetric[] = [];
  for (const [i, spec] of specs.entries()) {
    const existing = found[i] ?? null;
    if (existing) {
      out.push({ spec, metric: existing, created: false });
      continue;
    }
    const metric = await admin.createMetric(
      {
        name: spec.name,
        ...(spec.description === undefined ? {} : { description: spec.description }),
        aggregation: spec.aggregation,
        direction: spec.direction,
        definition: { version: 1, event: spec.event },
      },
      approvalFor("metric.create"),
    );
    out.push({ spec, metric, created: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// experiment
// ---------------------------------------------------------------------------

export interface ExpectedExperiment {
  experimentKey: string;
  featureId: number;
  controlType: FeatureValueType;
  controlValue: string | number | boolean;
  rolloutPercentage: number;
  /** MV option id -> percentage allocation. */
  weightsByOptionId: Record<number, number>;
  /** Metric ids and expected_direction labels, PRIMARY FIRST. */
  metrics: { metricId: number; expectedDirection: ExpectedDirection }[];
}

export function experimentMismatches(detail: ExperimentDetail, expected: ExpectedExperiment): string[] {
  const out: string[] = [];
  if (detail.name !== expected.experimentKey) out.push(`experiment name is "${detail.name}", expected "${expected.experimentKey}"`);
  if (detail.feature.id !== expected.featureId) out.push(`experiment is on feature ${detail.feature.id}, expected ${expected.featureId}`);

  const first = detail.metrics[0];
  const primary = expected.metrics[0];
  if (!first || !primary || first.metric !== primary.metricId) {
    out.push(`metrics[0] is metric ${first?.metric ?? "none"}, expected the primary metric ${primary?.metricId ?? "none"} (the dashboard graphs metrics[0] only)`);
  }
  const have = new Map(detail.metrics.map((m) => [m.metric, m.expected_direction]));
  if (detail.metrics.length !== expected.metrics.length) {
    out.push(`experiment has ${detail.metrics.length} metrics, expected ${expected.metrics.length}`);
  }
  for (const m of expected.metrics) {
    const dir = have.get(m.metricId);
    if (dir === undefined) out.push(`metric ${m.metricId} is not attached`);
    else if (dir !== m.expectedDirection) out.push(`metric ${m.metricId} expected_direction is ${dir}, expected ${m.expectedDirection}`);
  }

  const r = detail.experiment_rollout;
  if (r === null) {
    out.push("experiment has no rollout configuration");
    return out;
  }
  if (!close(r.rollout_percentage, expected.rolloutPercentage)) {
    out.push(`rollout_percentage is ${r.rollout_percentage}, expected ${expected.rolloutPercentage}`);
  }
  if (!valuesEqual(expected.controlType, r.feature_state_value.value, expected.controlValue)) {
    out.push(`rollout control value is ${JSON.stringify(r.feature_state_value.value)}, expected ${JSON.stringify(expected.controlValue)}`);
  }
  const got = new Map(r.multivariate_feature_state_values.map((v) => [v.multivariate_feature_option, v.percentage_allocation]));
  for (const [idText, pct] of Object.entries(expected.weightsByOptionId)) {
    const id = Number(idText);
    const actual = got.get(id);
    if (actual === undefined) out.push(`MV option ${id} is missing from the rollout`);
    else if (!close(actual, pct)) out.push(`MV option ${id} allocation is ${actual}, expected ${pct}`);
  }
  for (const [id, pct] of got) {
    if (expected.weightsByOptionId[id] === undefined && pct > 0) out.push(`rollout allocates ${pct}% to MV option ${id}, which is not in the pre-registration`);
  }
  return out;
}

export function expectedExperiment(body: PreregBody, featureId: number, idsByKey: Record<string, number>, metrics: EnsuredMetric[]): ExpectedExperiment {
  const weightsByOptionId: Record<number, number> = {};
  for (const v of body.variations) {
    const id = idsByKey[v.key];
    if (id === undefined) throw new ContractError(`No MV option id for variation "${v.key}"`);
    weightsByOptionId[id] = v.weight;
  }
  return {
    experimentKey: body.experimentKey,
    featureId,
    controlType: body.control.value.type,
    controlValue: body.control.value.value,
    rolloutPercentage: body.rolloutPercentage,
    weightsByOptionId,
    metrics: metrics.map((m) => ({ metricId: m.metric.id, expectedDirection: m.spec.expectedDirection })),
  };
}

/** The create body: primary metric first, rollout disabled until start/, weights from the prereg. */
export function buildCreateExperimentRequest(body: PreregBody, expected: ExpectedExperiment): CreateExperimentRequest {
  return {
    feature: expected.featureId,
    name: body.experimentKey,
    hypothesis: body.hypothesis,
    metrics: expected.metrics.map((m) => ({ metric: m.metricId, expected_direction: m.expectedDirection })),
    experiment_rollout: {
      enabled: false,
      rollout_percentage: body.rolloutPercentage,
      feature_state_value: { type: body.control.value.type, value: valueAsString(body.control.value.value) },
      multivariate_feature_state_values: Object.entries(expected.weightsByOptionId).map(([id, pct]) => ({
        multivariate_feature_option: Number(id),
        percentage_allocation: pct,
      })),
    },
  };
}

export async function ensureExperiment(
  admin: FlagsmithAdmin,
  body: PreregBody,
  parts: { featureId: number; idsByKey: Record<string, number>; metrics: EnsuredMetric[] },
  approvalFor: ApprovalFor,
): Promise<{ experiment: ExperimentDetail; created: boolean }> {
  const expected = expectedExperiment(body, parts.featureId, parts.idsByKey, parts.metrics);
  // Flagsmith 409s a second non-completed experiment on the same feature, so look first.
  const existing = await admin.findExperiment(body.flagKey);
  if (existing) {
    const detail = await admin.getExperiment(existing.id);
    const bad = experimentMismatches(detail, expected);
    if (bad.length > 0) throw new SetupMismatchError(`Existing experiment ${existing.id} on feature "${body.flagKey}"`, bad);
    return { experiment: detail, created: false };
  }
  const summary = await admin.createExperiment(buildCreateExperimentRequest(body, expected), approvalFor("experiment.create"));
  // Read back: confirms metrics[0] is the primary and the rollout was stored as sent.
  const detail = await admin.getExperiment(summary.id);
  const bad = experimentMismatches(detail, expected);
  if (bad.length > 0) throw new SetupMismatchError(`Newly created experiment ${summary.id} (read-back)`, bad);
  return { experiment: detail, created: true };
}

// ---------------------------------------------------------------------------
// whole setup + start
// ---------------------------------------------------------------------------

export interface ExperimentSetup {
  feature: FlagsmithFeature;
  /** Prereg variation key -> MV option integer id. */
  mvOptionIds: Record<string, number>;
  metrics: EnsuredMetric[];
  experiment: ExperimentDetail;
  created: { feature: boolean; mvOptionKeys: string[]; metricNames: string[]; experiment: boolean };
}

/**
 * List-then-create the whole object graph: feature, MV options, metrics, experiment (NOT started).
 * Existing objects are verified against the prereg; any mismatch throws SetupMismatchError.
 * Every mutating call asks `approvalFor(action)` for its own approval (single-use nonce), only when it is about to create.
 */
export async function ensureExperimentSetup(admin: FlagsmithAdmin, body: PreregBody, approvalFor: ApprovalFor): Promise<ExperimentSetup> {
  const { feature, created: featureCreated } = await ensureFeature(admin, body, approvalFor);
  const mv = await ensureMvOptions(admin, feature.id, body, approvalFor);
  const metrics = await ensureMetrics(admin, body, approvalFor);
  const { experiment, created: experimentCreated } = await ensureExperiment(
    admin,
    body,
    { featureId: feature.id, idsByKey: mv.idsByKey, metrics },
    approvalFor,
  );
  return {
    feature,
    mvOptionIds: mv.idsByKey,
    metrics,
    experiment,
    created: {
      feature: featureCreated,
      mvOptionKeys: mv.createdKeys,
      metricNames: metrics.filter((m) => m.created).map((m) => m.spec.name),
      experiment: experimentCreated,
    },
  };
}

/** Start unless already running. `completed` is a terminal state and is refused. */
export async function ensureStarted(
  admin: FlagsmithAdmin,
  experiment: Pick<ExperimentDetail, "id" | "status">,
  approvalFor: ApprovalFor,
): Promise<{ started: boolean; experiment: ExperimentSummary | null }> {
  if (experiment.status === "running") return { started: false, experiment: null };
  if (experiment.status === "completed") {
    throw new ContractError(`Experiment ${experiment.id} is completed and cannot be started`);
  }
  const summary = await admin.startExperiment(experiment.id, approvalFor("experiment.start"));
  return { started: true, experiment: summary };
}
