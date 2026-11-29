import { describe, expect, it } from "vitest";
import { CooldownError, type ReadoutRecord } from "@expilot/contracts";
import { runWatchLoop } from "../src/watch/loop.js";
import { initialWatchState, watchStep, WATCH_MIN_INTERVAL_SECONDS, type ReadoutSummary, type WatchAction, type WatchInput, type WatchState } from "../src/watch/step.js";
import { fakeClock, makeDecision } from "./helpers.js";

const T0 = new Date("2026-11-26T10:00:00.000Z");
const at = (secondsAfter: number) => new Date(T0.getTime() + secondsAfter * 1000);

function summary(kind: Parameters<typeof makeDecision>[0], over: Partial<ReadoutSummary> = {}): ReadoutSummary {
  return { at: T0.toISOString(), decision: makeDecision(kind), refresh: "requested", cooldownRemainingSeconds: null, ...over };
}

function started(config = {}): { state: WatchState; action: WatchAction } {
  return watchStep(initialWatchState(config), { type: "start" }, T0);
}

describe("watchStep", () => {
  it("clamps the poll interval to the Flagsmith cooldown", () => {
    expect(initialWatchState().intervalSeconds).toBe(WATCH_MIN_INTERVAL_SECONDS);
    expect(initialWatchState({ intervalSeconds: 10 }).intervalSeconds).toBe(300);
    expect(initialWatchState({ intervalSeconds: 900 }).intervalSeconds).toBe(900);
  });

  it("starts by asking for a readout", () => {
    expect(started().action).toEqual({ type: "run_readout" });
    expect(started().state.phase).toBe("polling");
  });

  it("after a non-terminal readout waits one interval measured from the readout time", () => {
    const { state } = started();
    const step = watchStep(state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, at(20));
    expect(step.action).toEqual({ type: "wait", seconds: 280, reason: "interval" });
    expect(step.state).toMatchObject({ phase: "waiting", ticks: 1, consecutiveErrors: 0 });
    // a slow readout that already used the whole interval still waits at least 1s
    const slow = watchStep(started().state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, at(1000));
    expect(slow.action).toEqual({ type: "wait", seconds: 1, reason: "interval" });
  });

  it("never waits less than the cooldown allows: a skipped refresh waits out the remaining cooldown", () => {
    const step = watchStep(started().state, { type: "readout_ok", readout: summary("KEEP_RUNNING", { refresh: "skipped_cooldown", cooldownRemainingSeconds: 140 }) }, T0);
    expect(step.action).toEqual({ type: "wait", seconds: 141, reason: "cooldown" });
  });

  it("then polls again after the wait elapses", () => {
    const waiting = watchStep(started().state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, T0);
    const next = watchStep(waiting.state, { type: "wait_elapsed" }, at(300));
    expect(next.action).toEqual({ type: "run_readout" });
    expect(next.state.phase).toBe("polling");
  });

  it.each(["SHIP", "ROLL_BACK", "INVALID", "INCONCLUSIVE"] as const)("stops at a terminal %s decision and hands over to Gate 2", (kind) => {
    const step = watchStep(started().state, { type: "readout_ok", readout: summary(kind) }, T0);
    expect(step.action).toMatchObject({ type: "await_gate2", decision: { kind } });
    expect(step.state.phase).toBe("gated");
  });

  it("is absorbing once gated: no input can restart polling or complete anything", () => {
    const gated = watchStep(started().state, { type: "readout_ok", readout: summary("SHIP") }, T0).state;
    const inputs: WatchInput[] = [{ type: "start" }, { type: "wait_elapsed" }, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, { type: "readout_failed", message: "x" }];
    for (const input of inputs) {
      const step = watchStep(gated, input, at(9999));
      expect(step.action.type).toBe("await_gate2");
      expect(step.state.phase).toBe("gated");
    }
  });

  it("stops on abort and on an externally closed experiment, and stays stopped", () => {
    const abort = watchStep(started().state, { type: "abort" }, T0);
    expect(abort.action).toEqual({ type: "stop", reason: "aborted" });
    expect(watchStep(abort.state, { type: "start" }, T0).action).toEqual({ type: "stop", reason: "aborted" });
    expect(watchStep(started().state, { type: "experiment_closed" }, T0).action).toEqual({ type: "stop", reason: "experiment_closed" });
  });

  it("treats a cooldown (429) failure as a wait, not an error", () => {
    const step = watchStep(started().state, { type: "readout_failed", message: "cooldown", retryAfterSeconds: 90 }, T0);
    expect(step.action).toEqual({ type: "wait", seconds: 91, reason: "cooldown", error: "cooldown" });
    expect(step.state.consecutiveErrors).toBe(0);
  });

  it("backs off on repeated failures and stops after the maximum", () => {
    let s = started().state;
    const waits: number[] = [];
    for (let i = 0; i < 2; i++) {
      const f = watchStep(s, { type: "readout_failed", message: "boom" }, T0);
      expect(f.action.type).toBe("wait");
      waits.push((f.action as { seconds: number }).seconds);
      s = watchStep(f.state, { type: "wait_elapsed" }, T0).state;
    }
    expect(waits).toEqual([60, 120]);
    expect(watchStep(s, { type: "readout_failed", message: "boom" }, T0).action).toEqual({ type: "stop", reason: "too_many_errors" });
  });

  it("a successful readout resets the error counter", () => {
    let s = started().state;
    const f = watchStep(s, { type: "readout_failed", message: "boom" }, T0);
    s = watchStep(f.state, { type: "wait_elapsed" }, T0).state;
    const ok = watchStep(s, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, T0);
    expect(ok.state.consecutiveErrors).toBe(0);
  });

  it("stops after maxTicks, but a terminal decision still wins over the tick limit", () => {
    const one = watchStep(started({ maxTicks: 1 }).state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, T0);
    expect(one.action).toEqual({ type: "stop", reason: "max_ticks" });
    const term = watchStep(started({ maxTicks: 1 }).state, { type: "readout_ok", readout: summary("SHIP") }, T0);
    expect(term.action.type).toBe("await_gate2");
  });

  it("throws on out-of-order inputs (a driver bug) instead of guessing", () => {
    expect(() => watchStep(initialWatchState(), { type: "wait_elapsed" }, T0)).toThrow(/not valid in phase idle/);
    expect(() => watchStep(started().state, { type: "start" }, T0)).toThrow(/not valid in phase polling/);
  });

  it("is pure: the input state is never mutated and the same input gives the same output", () => {
    const { state } = started();
    const frozen = JSON.stringify(state);
    const a = watchStep(state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, T0);
    const b = watchStep(state, { type: "readout_ok", readout: summary("KEEP_RUNNING") }, T0);
    expect(JSON.stringify(state)).toBe(frozen);
    expect(a).toEqual(b);
  });

  it("has no action that can close or complete an experiment (exhaustive over the action union)", () => {
    const kinds = new Set<WatchAction["type"]>();
    const everyAction: WatchAction[] = [
      { type: "run_readout" },
      { type: "wait", seconds: 1, reason: "interval" },
      { type: "await_gate2", decision: makeDecision("SHIP") },
      { type: "stop", reason: "aborted" },
    ];
    for (const a of everyAction) {
      switch (a.type) {
        case "run_readout":
        case "wait":
        case "await_gate2":
        case "stop":
          kinds.add(a.type);
          break;
        default: {
          const never: never = a;
          throw new Error(`unhandled ${String(never)}`);
        }
      }
    }
    expect([...kinds].sort()).toEqual(["await_gate2", "run_readout", "stop", "wait"]);
    expect([...kinds].some((k) => /close|complete|ship|apply|mutate/i.test(k))).toBe(false);
  });
});

function record(kind: Parameters<typeof makeDecision>[0], over: Partial<ReadoutRecord> = {}, atIso = T0.toISOString()): ReadoutRecord {
  return { at: atIso, decision: makeDecision(kind), refresh: "requested", cooldownRemainingSeconds: null, ...over } as unknown as ReadoutRecord;
}

describe("runWatchLoop", () => {
  it("polls through the interval (virtual sleep) and stops at the first terminal decision without any close call", async () => {
    const clock = fakeClock();
    const kinds = ["KEEP_RUNNING", "KEEP_RUNNING", "SHIP", "KEEP_RUNNING"] as const;
    let n = 0;
    const events = [];
    for await (const e of runWatchLoop({ clock, readout: async () => record(kinds[n++] ?? "KEEP_RUNNING", {}, clock.now().toISOString()) })) events.push(e);
    expect(n).toBe(3);
    expect(events.map((e) => e.type)).toEqual(["tick", "waiting", "tick", "waiting", "tick", "terminal"]);
    expect(clock.sleeps).toEqual([300_000, 300_000]);
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "terminal", decision: { kind: "SHIP" } });
  });

  it("converts a CooldownError into a cooldown wait, then continues", async () => {
    const clock = fakeClock();
    let n = 0;
    const events = [];
    for await (const e of runWatchLoop({
      clock,
      readout: async () => {
        if (n++ === 0) throw new CooldownError(120);
        return record("ROLL_BACK");
      },
    })) events.push(e);
    expect(events.map((e) => e.type)).toEqual(["waiting", "tick", "terminal"]);
    expect(events[0]).toEqual({ type: "waiting", reason: "cooldown", seconds: 121 });
    expect(clock.sleeps).toEqual([121_000]);
  });

  it("surfaces non-cooldown failures as error events with backoff, then gives up", async () => {
    const clock = fakeClock();
    const events = [];
    for await (const e of runWatchLoop({ clock, readout: async () => Promise.reject(new Error("results timed out")) })) events.push(e);
    expect(events.map((e) => e.type)).toEqual(["error", "waiting", "error", "waiting", "error"]);
    expect(events[0]).toEqual({ type: "error", message: "results timed out" });
    expect(clock.sleeps).toEqual([60_000, 120_000]);
  });

  it("stops promptly on abort, including in the middle of a wait", async () => {
    const ctl = new AbortController();
    const clock = {
      ...fakeClock(),
      sleep: () => new Promise<void>(() => undefined), // never resolves: only the abort can end the wait
    };
    const events: string[] = [];
    const run = (async () => {
      for await (const e of runWatchLoop({ clock, signal: ctl.signal, readout: async () => record("KEEP_RUNNING") })) {
        events.push(e.type);
        if (e.type === "waiting") queueMicrotask(() => ctl.abort());
      }
    })();
    await run;
    expect(events).toEqual(["tick", "waiting"]);
  });

  it("does not start polling when already aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    let called = false;
    const events = [];
    for await (const e of runWatchLoop({ clock: fakeClock(), signal: ctl.signal, readout: async () => ((called = true), record("SHIP")) })) events.push(e);
    expect(called).toBe(false);
    expect(events).toEqual([]);
  });

  it("honours maxTicks with an explanatory event", async () => {
    const events = [];
    for await (const e of runWatchLoop({ clock: fakeClock(), maxTicks: 2, readout: async () => record("KEEP_RUNNING") })) events.push(e.type);
    expect(events).toEqual(["tick", "waiting", "tick", "error"]);
  });
});
