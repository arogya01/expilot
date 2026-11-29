import { computePayload } from "./results.js";
import type { AdminContext } from "./admin-routes.js";
import type { ExperimentRow } from "./types.js";

/**
 * Run the results computation for an experiment now (the real thing is a background task).
 * Fails like Flagsmith does: without a warehouse connection, or when a test injected a failure, `last_error_at`
 * is set and the last good payload is kept.
 */
export function computeAndStore(ctx: AdminContext, experiment: ExperimentRow): void {
  const { state, options } = ctx;
  const row = experiment.results;
  if (!row) return;
  row.pendingReadyAtMs = null;

  if (state.failNextComputation || !state.hasEventsWarehouse()) {
    state.failNextComputation = false;
    row.lastErrorAt = state.nowIso();
    return;
  }
  const feature = state.feature(experiment.featureId);
  if (!feature) {
    row.lastErrorAt = state.nowIso();
    return;
  }
  // Window is [started_at, ended_at or now). For a running experiment the exclusive bound is `now + 1ms` so events
  // stamped in the current millisecond (SDK timestamps are ms; tests use one clock) are included.
  const endMs = experiment.endedAt ? Date.parse(experiment.endedAt) : state.nowMs() + 1;
  const metrics = experiment.attachments.flatMap((a) => {
    const m = state.metric(a.metricId);
    return m ? [m] : [];
  });
  row.payload = computePayload({
    events: state.events,
    experiment,
    feature,
    metrics,
    endMs,
    reverseMetrics: options.reverseResultsMetrics,
  });
  // Real source (api/experimentation/tasks.py): as_of = experiment.ended_at or now. After completion as_of is pinned to ended_at.
  row.asOf = experiment.status === "completed" && experiment.endedAt !== null ? experiment.endedAt : state.nowIso();
  // Final only when computed at or after completion (contract 5.3: a refresh AFTER completion freezes results).
  row.isFinal = experiment.status === "completed" && experiment.endedAt !== null && Date.parse(row.asOf) >= Date.parse(experiment.endedAt);
}

/** Finish a delayed computation once its ready time has passed (lazy: runs on the next request that touches results). */
export function settlePending(ctx: AdminContext, experiment: ExperimentRow): void {
  const row = experiment.results;
  if (row && row.pendingReadyAtMs !== null && ctx.state.nowMs() >= row.pendingReadyAtMs) {
    computeAndStore(ctx, experiment);
  }
}
