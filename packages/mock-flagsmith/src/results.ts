import {
  CONTROL_VARIANT_KEY,
  EXPOSURE_EVENT_NAME,
  type FlagsmithInference,
  type FlagsmithMetricResult,
  type FlagsmithResultsPayload,
  type FlagsmithVariantCounts,
  type MetricAggregation,
} from "@expilot/contracts";
import { flagsmithInference } from "./normal.js";
import type { ExperimentRow, FeatureRow, MetricRow, StoredEvent } from "./types.js";

/**
 * Results computed from events actually received (attribution rules from contract 7.2):
 *  - exposure = earliest `$flag_exposure` per identity for the feature inside [start, end); variant = event value;
 *    an identity with more than one distinct value is quarantined (excluded from every arm).
 *  - conversion = event named like the metric's event, same identifier, timestamp >= the identity's first exposure.
 *  - mean aggregation: identities with no qualifying events count as 0 (the contract did not trace this: ASSUMPTION).
 */

interface Exposure {
  variant: string;
  firstTimestamp: number;
}

export function attributeExposures(events: StoredEvent[], featureName: string, startMs: number, endMs: number): Map<string, Exposure> {
  const earliest = new Map<string, StoredEvent>();
  const values = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.event !== EXPOSURE_EVENT_NAME || e.featureName !== featureName || e.identifier === null) continue;
    if (e.timestamp < startMs || e.timestamp >= endMs) continue;
    const seen = values.get(e.identifier) ?? new Set<string>();
    seen.add(e.value ?? "");
    values.set(e.identifier, seen);
    const best = earliest.get(e.identifier);
    if (!best || e.timestamp < best.timestamp || (e.timestamp === best.timestamp && e.seq < best.seq)) {
      earliest.set(e.identifier, e);
    }
  }
  const out = new Map<string, Exposure>();
  for (const [identifier, event] of earliest) {
    if ((values.get(identifier)?.size ?? 0) > 1) continue; // quarantined
    out.set(identifier, { variant: event.value ?? "", firstTimestamp: event.timestamp });
  }
  return out;
}

function numericValue(value: string | null): number {
  if (value === null) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function identityValue(aggregation: MetricAggregation, qualifying: StoredEvent[]): number {
  switch (aggregation) {
    case "occurrence":
      return qualifying.length > 0 ? 1 : 0;
    case "count":
      return qualifying.length;
    case "sum":
      return qualifying.reduce((acc, e) => acc + numericValue(e.value), 0);
    case "mean":
      return qualifying.length > 0 ? qualifying.reduce((acc, e) => acc + numericValue(e.value), 0) / qualifying.length : 0;
  }
}

function hourBucket(ms: number): string {
  const d = new Date(Math.floor(ms / 3_600_000) * 3_600_000);
  return d.toISOString().replace(".000Z", "Z");
}

function addToBucket(map: Map<string, Record<string, number>>, bucket: string, variant: string): void {
  const entry = map.get(bucket) ?? {};
  entry[variant] = (entry[variant] ?? 0) + 1;
  map.set(bucket, entry);
}

function toPoints<K extends string>(map: Map<string, Record<string, number>>, field: K): Array<{ bucket: string } & Record<K, Record<string, number>>> {
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, counts]) => ({ bucket, [field]: counts }) as { bucket: string } & Record<K, Record<string, number>>);
}

export interface ComputeInput {
  events: StoredEvent[];
  experiment: ExperimentRow;
  feature: FeatureRow;
  /** Metrics in attachment order. */
  metrics: MetricRow[];
  endMs: number;
  reverseMetrics: boolean;
}

export function computePayload(input: ComputeInput): FlagsmithResultsPayload {
  const { events, experiment, feature, metrics } = input;
  const startMs = experiment.startedAt ? Date.parse(experiment.startedAt) : input.endMs;
  const exposures = attributeExposures(events, feature.name, startMs, input.endMs);

  const armKeys = new Set<string>([CONTROL_VARIANT_KEY, ...feature.options.map((o) => o.key)]);
  for (const exposure of exposures.values()) armKeys.add(exposure.variant);
  const treatmentKeys = feature.options.map((o) => o.key);

  const exposureBuckets = new Map<string, Record<string, number>>();
  for (const exposure of exposures.values()) addToBucket(exposureBuckets, hourBucket(exposure.firstTimestamp), exposure.variant);

  const metricResults: FlagsmithMetricResult[] = metrics.map((metric) => {
    const perIdentity = new Map<string, StoredEvent[]>();
    for (const e of events) {
      if (e.event !== metric.event || e.identifier === null) continue;
      const exposure = exposures.get(e.identifier);
      if (!exposure) continue;
      if (e.timestamp < exposure.firstTimestamp || e.timestamp < startMs || e.timestamp >= input.endMs) continue;
      const list = perIdentity.get(e.identifier) ?? [];
      list.push(e);
      perIdentity.set(e.identifier, list);
    }

    const variants: Record<string, FlagsmithVariantCounts> = {};
    for (const key of armKeys) variants[key] = { n: 0, sum: 0, sum_squares: 0 };
    const conversionBuckets = new Map<string, Record<string, number>>();
    for (const [identifier, exposure] of exposures) {
      const arm = variants[exposure.variant];
      if (!arm) continue;
      const qualifying = perIdentity.get(identifier) ?? [];
      const value = identityValue(metric.aggregation, qualifying);
      arm.n += 1;
      arm.sum += value;
      arm.sum_squares += value * value;
      if (metric.aggregation === "occurrence" && qualifying.length > 0) {
        const first = Math.min(...qualifying.map((e) => e.timestamp));
        addToBucket(conversionBuckets, hourBucket(first), exposure.variant);
      }
    }

    const inference: Record<string, FlagsmithInference | null> = {};
    for (const key of treatmentKeys) {
      const arm = variants[key];
      inference[key] = arm ? flagsmithInference(variants[CONTROL_VARIANT_KEY], arm, metric.aggregation, metric.direction) : null;
    }

    return {
      metric_id: metric.id,
      variants,
      inference,
      conversions_timeseries:
        metric.aggregation === "occurrence"
          ? { granularity: "hour", points: toPoints(conversionBuckets, "converted_identities") }
          : null,
    };
  });

  return {
    srm_p_value: null, // contract 7.3: null for every API/UI-created experiment
    metrics: input.reverseMetrics ? [...metricResults].reverse() : metricResults,
    exposures_timeseries: { granularity: "hour", points: toPoints(exposureBuckets, "new_identities") },
  };
}
