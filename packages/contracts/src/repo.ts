import { z } from "zod";

/** Scan of the TARGET repo (the app being experimented on). Produced by @expilot/agent's read-only repo tool. */

export const SdkNameSchema = z.enum(["@flagsmith/flagsmith", "@flagsmith/nodejs", "flagsmith"]);
export type SdkName = z.infer<typeof SdkNameSchema>;

export const SdkDependencySchema = z.strictObject({
  name: SdkNameSchema,
  /** Declared range, e.g. "^12.6.0" (package.json / requirements). */
  declared: z.string(),
  /** Exact installed or lock version when resolvable, else null. */
  resolved: z.string().nullable(),
  file: z.string(),
  /** Floor from MIN_SDK_VERSIONS satisfied (by resolved if present, else lowest version the range allows). */
  meetsMinimum: z.boolean(),
});
export type SdkDependency = z.infer<typeof SdkDependencySchema>;

export const EventsUrlUsageSchema = z.strictObject({
  file: z.string(),
  line: z.number().int().positive(),
  /** Literal value if statically resolvable, else null (e.g. env var). */
  value: z.string().nullable(),
  /** Env var name when the value is read from process.env/import.meta.env. */
  envVar: z.string().nullable(),
  /** Value ends with "/api/" and not "/api/v1/" (null when unresolvable). */
  ok: z.boolean().nullable(),
});
export type EventsUrlUsage = z.infer<typeof EventsUrlUsageSchema>;

export const TrackedEventSchema = z.strictObject({
  event: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
});
export type TrackedEvent = z.infer<typeof TrackedEventSchema>;

export const FlagUsageSchema = z.strictObject({
  flagKey: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
  /** getExperimentFlag | useExperiment | getFlags | useFlags | hasFeature | getValue ... (as written). */
  call: z.string(),
  /** String literals compared against the flag value/variant near the call site (candidate variation keys). */
  variationLiterals: z.array(z.string()),
});
export type FlagUsage = z.infer<typeof FlagUsageSchema>;

export const RepoScanSchema = z.strictObject({
  root: z.string(),
  scannedFiles: z.number().int().nonnegative(),
  sdks: z.array(SdkDependencySchema),
  eventsUrls: z.array(EventsUrlUsageSchema),
  trackedEvents: z.array(TrackedEventSchema),
  flagUsages: z.array(FlagUsageSchema),
});
export type RepoScan = z.infer<typeof RepoScanSchema>;

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export const PreflightCheckIdSchema = z.enum([
  "warehouse_connection",
  "sdk_version",
  "events_url",
  "variation_keys_match",
  "metric_events_tracked",
  "flag_used_in_code",
  "primary_metric_first",
  "mv_option_keys",
  "experiment_slot_free",
]);
export type PreflightCheckId = z.infer<typeof PreflightCheckIdSchema>;

export const PreflightCheckSchema = z.strictObject({
  id: PreflightCheckIdSchema,
  title: z.string(),
  status: z.enum(["pass", "fail", "warn", "skip"]),
  /** A failing blocking check stops launch. `warn` never blocks. */
  blocking: z.boolean(),
  detail: z.string(),
  remediation: z.string().nullable(),
  /** file:line style pointers. */
  evidence: z.array(z.string()),
});
export type PreflightCheck = z.infer<typeof PreflightCheckSchema>;

export const PreflightReportSchema = z.strictObject({
  experimentKey: z.string(),
  ranAt: z.string(),
  checks: z.array(PreflightCheckSchema),
  /** No blocking check has status "fail". */
  passed: z.boolean(),
});
export type PreflightReport = z.infer<typeof PreflightReportSchema>;
