import {
  CONTROL_VARIANT_KEY,
  ContractError,
  NormalizedResultsSchema,
  RESULTS_POLL_INTERVAL_SECONDS,
  RESULTS_POLL_TIMEOUT_SECONDS,
  type Clock,
  type DataLabel,
  type ExperimentDetail,
  type FlagsmithAdmin,
  type FlagsmithInference,
  type FlagsmithMetricResult,
  type FlagsmithResultsObject,
  type NormalizedArm,
  type NormalizedMetric,
  type NormalizedResults,
  type PreregBody,
} from "@expilot/contracts";

export interface NormalizeInput {
  experimentKey: string;
  experiment: ExperimentDetail;
  results: FlagsmithResultsObject;
  prereg: PreregBody;
  dataLabel: DataLabel;
  fetchedAt: string;
}

function toArm(variantKey: string, counts: { n: number; sum: number; sum_squares: number } | undefined, occurrence: boolean): NormalizedArm {
  const identities = counts ? Math.max(0, Math.round(counts.n)) : 0;
  const sum = counts?.sum ?? 0;
  const sumSquares = counts?.sum_squares ?? 0;
  const conversions = occurrence ? Math.max(0, Math.round(sum)) : null;
  const mean = identities === 0 ? null : (occurrence ? (conversions ?? 0) : sum) / identities;
  return { variantKey, isControl: variantKey === CONTROL_VARIANT_KEY, identities, sum, sumSquares, conversions, mean };
}

/**
 * Raw Flagsmith results -> NormalizedResults. Metrics are mapped by metric_id (never by index) through the
 * experiment's attachments (metric_name == prereg metric name). Arms are control first, then prereg order, and
 * always complete (zero counts when Flagsmith omitted an arm). Primary metric first, then guardrails.
 */
export function normalizeResults(input: NormalizeInput): NormalizedResults {
  const { experiment, results, prereg } = input;
  if (!results.payload) {
    throw new ContractError("Flagsmith results have no payload yet (no computation has finished)", { endpoint: "GET experiments/{id}/results/" });
  }
  const payload = results.payload;
  const armKeys = [CONTROL_VARIANT_KEY, ...prereg.variations.map((v) => v.key)];
  const treatmentKeys = armKeys.slice(1);

  const defs = [
    { role: "primary", def: prereg.primaryMetric.metric },
    ...prereg.guardrails.map((g) => ({ role: "guardrail", def: g.metric })),
  ];
  const resultById = new Map<number, FlagsmithMetricResult>(payload.metrics.map((m) => [m.metric_id, m]));

  const metrics: NormalizedMetric[] = [];
  const unexpectedArms: Record<string, number> = {};
  for (const { def } of defs) {
    const attachment = experiment.metrics.find((a) => a.metric_name === def.name);
    if (!attachment) continue;
    const result = resultById.get(attachment.metric);
    if (!result) continue;

    // An arm Flagsmith reports that the pre-registration does not know is an assignment failure, not a parse error:
    // it is carried into identitiesByArm so the SRM check flags it (expected share 0) and the decision is INVALID.
    if (def === prereg.primaryMetric.metric) {
      for (const key of Object.keys(result.variants)) {
        const counts = result.variants[key];
        if (!armKeys.includes(key) && counts && counts.n > 0) unexpectedArms[key] = counts.n;
      }
    }
    const occurrence = attachment.aggregation === "occurrence";
    const inference: Record<string, FlagsmithInference | null> = {};
    for (const key of treatmentKeys) inference[key] = result.inference?.[key] ?? null;
    metrics.push({
      metricId: attachment.metric,
      metricName: def.name,
      event: def.event,
      aggregation: attachment.aggregation,
      direction: attachment.direction,
      arms: armKeys.map((key) => toArm(key, result.variants[key], occurrence)),
      flagsmithInference: inference,
    });
  }

  const primary = metrics.find((m) => m.metricName === prereg.primaryMetric.metric.name);
  if (!primary) {
    throw new ContractError(`Primary metric "${prereg.primaryMetric.metric.name}" is not attached to the experiment or missing from the results`, {
      endpoint: "GET experiments/{id}/results/",
    });
  }
  const identitiesByArm: Record<string, number> = {};
  for (const arm of primary.arms) identitiesByArm[arm.variantKey] = arm.identities;
  Object.assign(identitiesByArm, unexpectedArms);
  const totalIdentities = Object.values(identitiesByArm).reduce((s, n) => s + n, 0);

  return NormalizedResultsSchema.parse({
    experimentKey: input.experimentKey,
    experimentId: experiment.id,
    fetchedAt: input.fetchedAt,
    asOf: results.as_of ?? null,
    refreshRequestedAt: results.refresh_requested_at ?? null,
    lastErrorAt: results.last_error_at ?? null,
    isFinal: results.is_final,
    dataLabel: input.dataLabel,
    identitiesByArm,
    totalIdentities,
    flagsmithSrmPValue: payload.srm_p_value ?? null,
    metrics,
  });
}

export interface PollOptions {
  /** When ExPilot requested the refresh (the admin client's Clock). Used only when the server reports no refresh_requested_at. */
  requestedAt: string;
  clock: Clock;
  intervalSeconds?: number;
  timeoutSeconds?: number;
}

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/**
 * Contract 5.4 polling protocol. After results/refresh/ (202) poll GET results/ every interval (10 s) up to the
 * timeout (120 s). Done when `as_of >= refresh_requested_at` (SERVER timestamps, so client clock skew cannot stall
 * the poll; `requestedAt` is only the fallback when the server reports none). Failed when `last_error_at > as_of`
 * and that error belongs to this refresh (`last_error_at >= refresh_requested_at`): the last good payload is kept
 * server-side, but this refresh did not produce fresher data, so a ContractError is thrown. Timeout -> ContractError.
 * A payload with `is_final: true` (experiment completed, a refresh has run since) is returned at once.
 */
export async function pollResults(admin: FlagsmithAdmin, experimentId: number, opts: PollOptions): Promise<FlagsmithResultsObject> {
  const intervalMs = (opts.intervalSeconds ?? RESULTS_POLL_INTERVAL_SECONDS) * 1000;
  const timeoutMs = (opts.timeoutSeconds ?? RESULTS_POLL_TIMEOUT_SECONDS) * 1000;
  const maxPolls = Math.floor(timeoutMs / intervalMs) + 1;
  const fallbackRequested = ms(opts.requestedAt);
  const endpoint = "GET experiments/{id}/results/";

  for (let i = 0; i < maxPolls; i++) {
    const { results } = await admin.getResults(experimentId);
    if (results) {
      const requested = ms(results.refresh_requested_at) ?? fallbackRequested;
      const asOf = ms(results.as_of);
      const lastError = ms(results.last_error_at);
      if (lastError !== null && (asOf === null || lastError > asOf) && (requested === null || lastError >= requested)) {
        throw new ContractError(`Flagsmith failed to compute results (last_error_at ${results.last_error_at})`, {
          endpoint,
          details: { as_of: results.as_of ?? null, last_error_at: results.last_error_at },
        });
      }
      // After complete/ the server pins as_of to ended_at (api/experimentation/tasks.py: as_of = ended_at or now), which is
      // EARLIER than refresh_requested_at, so `asOf >= requested` can never hold; is_final (as_of >= ended_at) is the signal.
      if (results.is_final && results.payload) return results;
      if (asOf !== null && (requested === null || asOf >= requested)) {
        if (!results.payload) throw new ContractError("Flagsmith reported as_of but no payload", { endpoint });
        return results;
      }
    }
    if (i < maxPolls - 1) await opts.clock.sleep(intervalMs);
  }
  throw new ContractError(`Timed out after ${opts.timeoutSeconds ?? RESULTS_POLL_TIMEOUT_SECONDS}s waiting for results to refresh`, { endpoint });
}
