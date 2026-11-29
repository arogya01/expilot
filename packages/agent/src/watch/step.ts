import { ExpilotError, RESULTS_REFRESH_COOLDOWN_SECONDS, type Decision, type ReadoutRecord } from "@expilot/contracts";

/**
 * Watch loop as a PURE step function: (state, input, now) -> (state, action).
 * No I/O, no clock reads, no randomness. The driver (`runWatchLoop`) performs the actions.
 *
 * SAFETY: `WatchAction` has no variant that closes, completes, pauses, or otherwise mutates an experiment.
 * The only way out of a terminal decision is `await_gate2`, which hands control to the human gate.
 */

/** The poll interval can never be shorter than Flagsmith's results-refresh cooldown. */
export const WATCH_MIN_INTERVAL_SECONDS = RESULTS_REFRESH_COOLDOWN_SECONDS;
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
const ERROR_BACKOFF_BASE_SECONDS = 60;

export type WatchPhase = "idle" | "polling" | "waiting" | "gated" | "stopped";
export type WatchStopReason = "aborted" | "max_ticks" | "too_many_errors" | "experiment_closed";

export interface WatchConfig {
  /** Requested poll interval; raised to WATCH_MIN_INTERVAL_SECONDS if lower. */
  intervalSeconds?: number;
  maxConsecutiveErrors?: number;
  /** Stop after this many successful readouts (tests / bounded runs). */
  maxTicks?: number;
}

export interface WatchState {
  readonly phase: WatchPhase;
  /** Effective interval, already clamped to the cooldown floor. */
  readonly intervalSeconds: number;
  readonly maxConsecutiveErrors: number;
  readonly maxTicks: number | null;
  readonly ticks: number;
  readonly consecutiveErrors: number;
  readonly lastReadoutAt: string | null;
  /** Set once a terminal decision was seen. */
  readonly decision: Decision | null;
  readonly stopReason: WatchStopReason | null;
}

/** What the loop needs to know about a finished readout. */
export type ReadoutSummary = Pick<ReadoutRecord, "at" | "decision" | "refresh" | "cooldownRemainingSeconds">;

export type WatchInput =
  | { type: "start" }
  | { type: "readout_ok"; readout: ReadoutSummary }
  /** `retryAfterSeconds` is set for cooldown (429) failures; those are waits, not errors. */
  | { type: "readout_failed"; message: string; retryAfterSeconds?: number }
  | { type: "wait_elapsed" }
  | { type: "abort" }
  | { type: "experiment_closed" };

export type WatchAction =
  | { type: "run_readout" }
  | { type: "wait"; seconds: number; reason: "interval" | "cooldown" | "retry"; error?: string }
  | { type: "await_gate2"; decision: Decision }
  | { type: "stop"; reason: WatchStopReason };

export interface WatchStep {
  state: WatchState;
  action: WatchAction;
}

export function initialWatchState(config: WatchConfig = {}): WatchState {
  return {
    phase: "idle",
    intervalSeconds: Math.max(config.intervalSeconds ?? WATCH_MIN_INTERVAL_SECONDS, WATCH_MIN_INTERVAL_SECONDS),
    maxConsecutiveErrors: config.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS,
    maxTicks: config.maxTicks ?? null,
    ticks: 0,
    consecutiveErrors: 0,
    lastReadoutAt: null,
    decision: null,
    stopReason: null,
  };
}

function stop(state: WatchState, reason: WatchStopReason): WatchStep {
  return { state: { ...state, phase: "stopped", stopReason: reason }, action: { type: "stop", reason } };
}

/** Seconds until the next poll: after a cooldown skip wait for the cooldown, else one interval after the readout. */
function nextWaitSeconds(state: WatchState, readout: ReadoutSummary, now: Date): { seconds: number; reason: "interval" | "cooldown" } {
  if (readout.refresh === "skipped_cooldown") {
    return { seconds: Math.max(1, (readout.cooldownRemainingSeconds ?? state.intervalSeconds) + 1), reason: "cooldown" };
  }
  const at = Date.parse(readout.at);
  if (Number.isNaN(at)) return { seconds: state.intervalSeconds, reason: "interval" };
  const dueMs = at + state.intervalSeconds * 1000 - now.getTime();
  return { seconds: Math.min(state.intervalSeconds, Math.max(1, Math.ceil(dueMs / 1000))), reason: "interval" };
}

export function watchStep(state: WatchState, input: WatchInput, now: Date): WatchStep {
  // Absorbing phases: a gated or stopped watch never polls again.
  if (state.phase === "stopped") return { state, action: { type: "stop", reason: state.stopReason ?? "aborted" } };
  if (input.type === "abort") return stop(state, "aborted");
  if (input.type === "experiment_closed") return stop(state, "experiment_closed");
  if (state.phase === "gated") {
    return { state, action: { type: "await_gate2", decision: state.decision as Decision } };
  }

  const invalid = (): never => {
    throw new ExpilotError(`watchStep: input ${input.type} is not valid in phase ${state.phase}`);
  };

  switch (input.type) {
    case "start": {
      if (state.phase !== "idle") return invalid();
      return { state: { ...state, phase: "polling" }, action: { type: "run_readout" } };
    }
    case "wait_elapsed": {
      if (state.phase !== "waiting") return invalid();
      return { state: { ...state, phase: "polling" }, action: { type: "run_readout" } };
    }
    case "readout_ok": {
      if (state.phase !== "polling") return invalid();
      const ticks = state.ticks + 1;
      const next: WatchState = { ...state, ticks, consecutiveErrors: 0, lastReadoutAt: input.readout.at, decision: input.readout.decision };
      if (input.readout.decision.terminal) {
        return { state: { ...next, phase: "gated" }, action: { type: "await_gate2", decision: input.readout.decision } };
      }
      if (next.maxTicks !== null && ticks >= next.maxTicks) return stop(next, "max_ticks");
      const wait = nextWaitSeconds(next, input.readout, now);
      return { state: { ...next, phase: "waiting" }, action: { type: "wait", seconds: wait.seconds, reason: wait.reason } };
    }
    case "readout_failed": {
      if (state.phase !== "polling") return invalid();
      if (input.retryAfterSeconds !== undefined) {
        return {
          state: { ...state, phase: "waiting" },
          action: { type: "wait", seconds: Math.max(1, Math.ceil(input.retryAfterSeconds) + 1), reason: "cooldown", error: input.message },
        };
      }
      const consecutiveErrors = state.consecutiveErrors + 1;
      const next: WatchState = { ...state, consecutiveErrors };
      if (consecutiveErrors >= state.maxConsecutiveErrors) return stop(next, "too_many_errors");
      const backoff = Math.min(state.intervalSeconds, ERROR_BACKOFF_BASE_SECONDS * 2 ** (consecutiveErrors - 1));
      return { state: { ...next, phase: "waiting" }, action: { type: "wait", seconds: backoff, reason: "retry", error: input.message } };
    }
  }
}
