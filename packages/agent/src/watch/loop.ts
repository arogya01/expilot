import { CooldownError, type Clock, type ReadoutRecord, type WatchEvent } from "@expilot/contracts";
import { initialWatchState, watchStep, type WatchAction, type WatchConfig, type WatchInput, type WatchState } from "./step.js";

export interface WatchLoopDeps extends WatchConfig {
  /** Runs one readout (refresh respecting the cooldown, fetch, stats, decision). Never completes an experiment. */
  readout(): Promise<ReadoutRecord>;
  clock: Clock;
  signal?: AbortSignal;
}

function abortable(sleep: Promise<void>, signal: AbortSignal | undefined): Promise<"slept" | "aborted"> {
  if (!signal) return sleep.then(() => "slept" as const);
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    sleep.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve("slept");
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Performs the actions chosen by `watchStep`: polls readouts no faster than the cooldown (waiting through
 * `Clock.sleep`), yields `tick` for every readout, and at the first terminal decision yields `tick` then
 * `terminal` and returns. It has no code path to `close`: completing the experiment is Gate 2, a human act.
 */
export async function* runWatchLoop(deps: WatchLoopDeps): AsyncGenerator<WatchEvent, void, undefined> {
  let state: WatchState = initialWatchState(deps);
  let lastReadout: ReadoutRecord | null = null;
  let input: WatchInput = { type: "start" };

  for (;;) {
    if (deps.signal?.aborted && state.phase !== "stopped") input = { type: "abort" };
    const step = watchStep(state, input, deps.clock.now());
    state = step.state;
    const action: WatchAction = step.action;

    if (action.type === "stop") {
      if (action.reason === "too_many_errors") yield { type: "error", message: "watch stopped after repeated readout failures" };
      if (action.reason === "max_ticks") yield { type: "error", message: "watch stopped: maximum number of readouts reached" };
      return;
    }
    if (action.type === "await_gate2") {
      if (lastReadout) yield { type: "terminal", decision: action.decision, readout: lastReadout };
      return;
    }
    if (action.type === "wait") {
      if (action.error !== undefined && action.reason === "retry") yield { type: "error", message: action.error };
      yield { type: "waiting", reason: action.reason === "cooldown" ? "cooldown" : "interval", seconds: action.seconds };
      const outcome = await abortable(deps.clock.sleep(action.seconds * 1000), deps.signal);
      input = outcome === "aborted" ? { type: "abort" } : { type: "wait_elapsed" };
      continue;
    }
    // action.type === "run_readout"
    try {
      const readout = await deps.readout();
      lastReadout = readout;
      yield { type: "tick", readout };
      input = { type: "readout_ok", readout };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      input = e instanceof CooldownError ? { type: "readout_failed", message, retryAfterSeconds: e.retryAfterSeconds } : { type: "readout_failed", message };
    }
  }
}
