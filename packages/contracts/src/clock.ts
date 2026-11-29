/** Injectable time source so every time-dependent piece of code is testable. */
export interface Clock {
  now(): Date;
  /** Resolve after `ms`. Test clocks advance virtual time instead of waiting. */
  sleep(ms: number): Promise<void>;
}

/** Injectable source of unguessable nonces for approvals (test doubles return fixed values). */
export interface NonceSource {
  next(): string;
}

/** Convenience: ISO 8601 UTC string for `clock.now()`. */
export function nowIso(clock: Clock): string {
  return clock.now().toISOString();
}
