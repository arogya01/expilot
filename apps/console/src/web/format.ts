export const pct = (x: number | null | undefined, digits = 1): string => (x === null || x === undefined ? "n/a" : `${(x * 100).toFixed(digits)}%`);
export const signedPct = (x: number, digits = 1): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(digits)}%`;
export const shortHash = (h: string): string => `${h.slice(0, 8)}…${h.slice(-6)}`;
export const int = (n: number): string => n.toLocaleString("en-US");

/** m:ss */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Seconds left of Flagsmith's refresh cooldown, from the last refresh request time. */
export function cooldownRemaining(lastRefreshAt: string | null, cooldownSeconds: number, nowMs: number): number {
  if (lastRefreshAt === null) return 0;
  const t = Date.parse(lastRefreshAt);
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.ceil(cooldownSeconds - (nowMs - t) / 1000));
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "n/a";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}
