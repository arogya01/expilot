import type { Clock } from "@expilot/contracts";

/** Wall-clock implementation used when the caller does not inject one. */
export function createSystemClock(): Clock {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export interface ManualClock extends Clock {
  /** Move virtual time forward. */
  advance(ms: number): void;
  set(date: Date): void;
}

/** Virtual clock: `sleep` advances time instead of waiting. Handy for cooldown and window tests. */
export function createManualClock(start: Date = new Date()): ManualClock {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    sleep: async (ms) => {
      current += ms;
    },
    advance: (ms) => {
      current += ms;
    },
    set: (date) => {
      current = date.getTime();
    },
  };
}
