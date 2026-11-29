import { z } from "zod";

const IsoString = z.iso.datetime({ offset: true });
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * experiments/<key>/audit.jsonl: one AuditEvent per line, a sha256 hash chain.
 *   hash = sha256hex(canonicalize({seq, ts, experimentKey, type, actor, data, prevHash}))
 *   first event: prevHash = AUDIT_GENESIS_HASH. Verified by `expilot audit verify <key>`.
 * Rationale: OSS/Free GET /audit/ returns 0 rows (audit_log_visibility_days = 0).
 */
export const AuditEventTypeSchema = z.enum([
  "prereg.drafted",
  "prereg.locked",
  "prereg.amended",
  "preflight.run",
  "gate.presented",
  "approval.granted",
  "approval.rejected",
  "flagsmith.call",
  "experiment.launched",
  "simulation.run",
  "readout.computed",
  "decision.made",
  "memo.generated",
  "override.used",
  "experiment.closed",
  "cleanup.generated",
  "watch.tick",
  "llm.call",
]);
export type AuditEventType = z.infer<typeof AuditEventTypeSchema>;

export const AuditActorSchema = z.enum(["human", "agent", "system"]);
export type AuditActor = z.infer<typeof AuditActorSchema>;

export const AuditEventSchema = z.strictObject({
  /** 0-based, contiguous. */
  seq: z.number().int().nonnegative(),
  ts: IsoString,
  experimentKey: z.string(),
  type: AuditEventTypeSchema,
  actor: AuditActorSchema,
  /** Redacted payload. MUST NOT contain API keys, Authorization headers, or the Approval signature. */
  data: z.record(z.string(), z.unknown()),
  prevHash: Sha256Hex,
  hash: Sha256Hex,
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

/** `data` shape for type "flagsmith.call". Keys redacted: never include headers. */
export const FlagsmithCallRecordSchema = z.strictObject({
  method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
  /** Path relative to the API base, with the env key replaced by "{env}". */
  path: z.string(),
  status: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  /** Request body for mutating calls (never secrets). */
  requestBody: z.unknown().optional(),
  /** Short summary of the response (ids, status), never the full body for big payloads. */
  responseSummary: z.unknown().optional(),
  approvalNonce: z.string().optional(),
  error: z.string().optional(),
});
export type FlagsmithCallRecord = z.infer<typeof FlagsmithCallRecordSchema>;

export interface AuditInput {
  experimentKey: string;
  type: AuditEventType;
  actor: AuditActor;
  data: Record<string, unknown>;
}

export interface AuditVerification {
  ok: boolean;
  count: number;
  /** seq of the first event whose chain link or hash is wrong. */
  brokenAtSeq?: number;
  reason?: string;
}

/** Append-only sink handed to everything that acts (admin client, services, simulator). */
export interface AuditSink {
  append(input: AuditInput): Promise<AuditEvent>;
}

export interface AuditLog extends AuditSink {
  read(experimentKey: string): Promise<AuditEvent[]>;
  verify(experimentKey: string): Promise<AuditVerification>;
}
