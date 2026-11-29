import { z } from "zod";
import { ExperimentStatusSchema } from "./flagsmith.js";
import { PreRegistrationSchema } from "./prereg.js";
import { NormalizedResultsSchema } from "./results.js";
import { DecisionSchema, StatsReportSchema } from "./stats.js";
import { MemoSchema } from "./llm.js";

/**
 * Runtime state on disk: experiments/<key>/ (gitignored except .gitkeep)
 *   prereg.json     PreRegistration (locked body + lock + amendments)
 *   state.json      ExperimentState (id maps, cooldown tracker, lifecycle)
 *   audit.jsonl     hash-chained AuditEvents
 *   readouts/<ISO-with-colons-replaced-by-dashes>.json   ReadoutRecord
 *   cleanup.patch   unified diff (+ cleanup.json: CleanupResult)
 */

const IsoString = z.string();

export const ExperimentLifecycleSchema = z.enum(["locked", "launched", "closed"]);
export type ExperimentLifecycle = z.infer<typeof ExperimentLifecycleSchema>;

export const ExperimentStateSchema = z.strictObject({
  experimentKey: z.string(),
  lifecycle: ExperimentLifecycleSchema,
  /** Path of the target repo given to `plan --repo`, absolute. null if none. */
  repoRoot: z.string().nullable(),
  /** Flagsmith ids learned during launch (list-then-create). null before launch. */
  flagsmith: z
    .strictObject({
      featureId: z.number().int(),
      experimentId: z.number().int(),
      /** prereg variation key -> MV option integer id (control has no option id). */
      mvOptionIds: z.record(z.string(), z.number().int()),
      /** metric event -> Flagsmith metric id. */
      metricIds: z.record(z.string(), z.number().int()),
      status: ExperimentStatusSchema,
      startedAt: IsoString.nullable(),
      endedAt: IsoString.nullable(),
    })
    .nullable(),
  launchedAt: IsoString.nullable(),
  /** Local cooldown tracker: ISO time of the last results/refresh/ we requested. */
  lastRefreshRequestedAt: IsoString.nullable(),
  lastReadoutAt: IsoString.nullable(),
  /** Any entry here makes every later readout dataLabel = "simulated". */
  simulationRuns: z.array(z.strictObject({ at: IsoString, users: z.number().int(), seed: z.number().int() })),
  closed: z
    .strictObject({
      at: IsoString,
      chosenKey: z.string(),
      decisionKind: z.string(),
      overrideReason: z.string().nullable(),
    })
    .nullable(),
});
export type ExperimentState = z.infer<typeof ExperimentStateSchema>;

export const ReadoutRecordSchema = z.strictObject({
  at: IsoString,
  /** PreRegistration.lock.currentSha256 the decision was computed under. A close refuses a readout from another prereg state. */
  preregHash: z.string().optional(),
  results: NormalizedResultsSchema,
  report: StatsReportSchema,
  decision: DecisionSchema,
  memo: MemoSchema,
  /** How this readout obtained fresh data. */
  refresh: z.enum(["requested", "skipped_cooldown", "not_requested"]),
  /** Seconds left on the cooldown when skipped, else null. */
  cooldownRemainingSeconds: z.number().int().nonnegative().nullable(),
});
export type ReadoutRecord = z.infer<typeof ReadoutRecordSchema>;


export interface ExperimentStore {
  readonly rootDir: string;
  listKeys(): Promise<string[]>;
  exists(key: string): Promise<boolean>;
  readPrereg(key: string): Promise<z.infer<typeof PreRegistrationSchema>>;
  /** Writing over an existing prereg is only legal through the amendment path (the service enforces it). */
  writePrereg(key: string, prereg: z.infer<typeof PreRegistrationSchema>): Promise<void>;
  readState(key: string): Promise<ExperimentState>;
  writeState(key: string, state: ExperimentState): Promise<void>;
  saveReadout(key: string, record: ReadoutRecord): Promise<string>;
  latestReadout(key: string): Promise<ReadoutRecord | null>;
  /** Absolute path under experiments/<key>/. */
  pathFor(key: string, ...segments: string[]): string;
}

// ---------------------------------------------------------------------------
// Runtime configuration (loaded from env by @expilot/agent `loadConfig`)
// ---------------------------------------------------------------------------

export const ExpilotConfigSchema = z.strictObject({
  flagsmith: z.enum(["mock", "live"]),
  llm: z.enum(["mock", "anthropic"]),
  /** Admin + SDK api URL, e.g. http://localhost:8000/api/v1/. In mock mode filled in by the mock server. */
  apiUrl: z.string().nullable(),
  /** SDK events URL option, e.g. http://localhost:8000/api/ (NOT /api/v1/). */
  eventsApiUrl: z.string().nullable(),
  /** Secrets: present only at runtime from env vars; never serialised, logged or put in audit data. */
  orgApiKey: z.string().nullable(),
  environmentKey: z.string().nullable(),
  serverKey: z.string().nullable(),
  projectId: z.number().int().nullable(),
  anthropicApiKey: z.string().nullable(),
  anthropicModel: z.string().nullable(),
  experimentsDir: z.string(),
});
export type ExpilotConfig = z.infer<typeof ExpilotConfigSchema>;
