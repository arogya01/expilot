import type { MockState } from "./store.js";
import type { AttachmentRow, ExperimentRow, FeatureRow, MetricRow, OptionRow, WarehouseRow } from "./types.js";

/** Row -> wire shapes (contract sections 3-6). Never emit a field the contract does not list. */

export function optionJson(o: OptionRow) {
  return {
    id: o.id,
    uuid: o.uuid,
    type: o.type,
    string_value: o.stringValue,
    integer_value: o.integerValue,
    boolean_value: o.booleanValue,
    default_percentage_allocation: o.defaultPercentageAllocation,
    key: o.key,
  };
}

export function featureJson(f: FeatureRow) {
  return {
    id: f.id,
    name: f.name,
    description: f.description,
    type: f.options.length > 0 ? "MULTIVARIATE" : "STANDARD",
    initial_value: f.initialValue,
    default_enabled: f.defaultEnabled,
    multivariate_options: [...f.options].sort((a, b) => a.id - b.id).map(optionJson),
  };
}

export function metricJson(state: MockState, m: MetricRow) {
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    aggregation: m.aggregation,
    direction: m.direction,
    definition: { version: 1, event: m.event },
    experiments: state.experiments
      .filter((e) => e.attachments.some((a) => a.metricId === m.id))
      .map((e) => ({ id: e.id, name: e.name, status: e.status })),
    created_at: m.createdAt,
    updated_at: m.updatedAt,
  };
}

export function attachmentJson(state: MockState, a: AttachmentRow) {
  const metric = state.metric(a.metricId);
  return {
    id: a.id,
    metric: a.metricId,
    metric_name: metric?.name ?? "",
    aggregation: metric?.aggregation ?? "mean",
    direction: metric?.direction ?? "up",
    expected_direction: a.expectedDirection,
    created_at: a.createdAt,
  };
}

function lifecycleFields(e: ExperimentRow) {
  return {
    id: e.id,
    name: e.name,
    hypothesis: e.hypothesis,
    status: e.status,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
    started_at: e.startedAt,
    ended_at: e.endedAt,
    rollout_decision: e.rolloutDecision,
    rollout_variant: e.rolloutVariant,
  };
}

/** create/patch response: `feature` is the integer id (metrics and experiment_rollout are write-only). */
export function experimentWriteJson(e: ExperimentRow) {
  return { ...lifecycleFields(e), feature: e.featureId };
}

/** list / start / pause / complete / rollout response ("ExperimentList"): `feature` expanded to {id, name}. */
export function experimentListJson(state: MockState, e: ExperimentRow) {
  const feature = state.feature(e.featureId);
  return { ...lifecycleFields(e), feature: { id: e.featureId, name: feature?.name ?? "" } };
}

export function experimentDetailJson(state: MockState, e: ExperimentRow) {
  const feature = state.feature(e.featureId);
  return {
    ...lifecycleFields(e),
    feature: feature
      ? {
          id: feature.id,
          name: feature.name,
          type: feature.options.length > 0 ? "MULTIVARIATE" : "STANDARD",
          initial_value: feature.initialValue,
          multivariate_options: [...feature.options].sort((a, b) => a.id - b.id).map(optionJson),
        }
      : { id: e.featureId, name: "", multivariate_options: [] },
    metrics: e.attachments.map((a) => attachmentJson(state, a)),
    experiment_rollout: {
      enabled: e.rollout.enabled,
      rollout_percentage: e.rollout.rolloutPercentage,
      feature_state_value: e.rollout.featureStateValue,
      multivariate_feature_state_values: e.rollout.mvValues,
      audience: e.rollout.audience ? { match: e.rollout.audience.match, segments: [] } : { match: "any", segments: [] },
    },
  };
}

export function warehouseJson(state: MockState, w: WarehouseRow, withStats: boolean) {
  const base = {
    id: w.id,
    warehouse_type: w.warehouseType,
    status: w.status,
    status_detail: w.statusDetail,
    name: w.name,
    config: w.config,
    created_at: w.createdAt,
  };
  if (!withStats) return base;
  const last = state.events[state.events.length - 1];
  return {
    ...base,
    total_events_received: state.events.length,
    unique_events_count: new Set(state.events.map((e) => e.event)).size,
    last_event_received_at: last ? last.receivedAt : null,
  };
}
