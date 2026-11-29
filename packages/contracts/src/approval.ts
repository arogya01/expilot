import { z } from "zod";
import type { Clock } from "./clock.js";

const IsoString = z.iso.datetime({ offset: true });
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * SAFETY MODEL. The LLM holds no mutating capability. Every mutating Flagsmith call needs an Approval that
 * only the human-facing layer can mint (CLI confirm prompt, or console POST with typed confirmation), and
 * that the Flagsmith admin client verifies at runtime via an ApprovalGuard (signature, nonce single-use,
 * action, target, prereg hash) and logs.
 */
export const ApprovalActionSchema = z.enum([
  "warehouse.create",
  "feature.create",
  "mv_option.create",
  "metric.create",
  "experiment.create",
  "experiment.attach_metric",
  "experiment.patch",
  "experiment.start",
  "experiment.pause",
  "experiment.complete",
  "experiment.rollout",
  /** Sending synthetic exposures/events into a LIVE Flagsmith environment (never needed against the mock). */
  "simulate.live",
  /** Amending a pre-registration after launch or after a readout (the rules changed while data existed). */
  "prereg.amend",
]);
export type ApprovalAction = z.infer<typeof ApprovalActionSchema>;

/** Which human gate produced this approval. Launch actions share Gate 1; experiment.complete is Gate 2. */
export const ApprovalGateSchema = z.enum(["gate1_launch", "gate2_close", "setup", "gate_simulate", "gate_amend"]);
export type ApprovalGate = z.infer<typeof ApprovalGateSchema>;

export const ApprovalSchema = z.strictObject({
  /** Unguessable, single use. */
  nonce: z.string().min(16),
  action: ApprovalActionSchema,
  /** Experiment key for experiment-scoped actions (e.g. "checkout_cta_copy"). */
  target: z.string().min(1),
  /** PreRegistration.lock.currentSha256 at approval time. */
  preregHash: Sha256Hex,
  gate: ApprovalGateSchema,
  /** Human identity (OS user for CLI, session label for console). Never "agent"/"llm". */
  approvedBy: z.string().min(1),
  /** Where it was minted. */
  channel: z.enum(["cli", "console"]),
  /** What the human typed (Gate 1: the flag key; Gate 2: the variation key). */
  typedConfirmation: z.string().min(1),
  /** Required (non-empty) when Gate 2 contradicts the Decision (--override "<reason>"); logged. */
  overrideReason: z.string().min(1).optional(),
  /** ISO string supplied by the Clock; never read from the system clock inside the schema. */
  issuedAt: IsoString,
  /** Seconds the approval stays valid after issuedAt. */
  ttlSeconds: z.number().int().positive(),
  /** HMAC-SHA256 hex over canonicalize(all other fields) with a per-process secret held by the ApprovalIssuer/ApprovalGuard. */
  signature: Sha256Hex,
});
export type Approval = z.infer<typeof ApprovalSchema>;

/** What a call site expects the approval to cover. */
export interface ApprovalExpectation {
  action: ApprovalAction;
  target: string;
  preregHash: string;
}

/** Description of a gate shown to the human. Produced by core services, rendered by the CLI/console. */
export interface GateRequest {
  gate: ApprovalGate;
  /** The set of actions this single approval will authorise (e.g. all of Gate 1's calls). */
  actions: ApprovalAction[];
  target: string;
  preregHash: string;
  /** Exact text the human must type. Gate 1: the flag key. Gate 2: an allowed variation key (or any control/variation key with override). */
  expectedConfirmation: string;
  /** Acceptable typed values (Gate 2 accepts several keys; others contain exactly expectedConfirmation). */
  acceptedConfirmations: string[];
  /** Lines to show above the prompt. */
  summary: string[];
}

/**
 * Human-facing layer ONLY. Never exported to LLM tool handlers. The implementation lives in @expilot/agent
 * but is constructed solely by apps/cli (after a prompt) and apps/console (after a typed POST).
 */
export interface ApprovalIssuer {
  /** Mints approvals for every action in `request.actions` (one nonce each). Throws ApprovalError('confirmation_mismatch') if typed text is not accepted. */
  issue(input: {
    request: GateRequest;
    typedConfirmation: string;
    approvedBy: string;
    channel: "cli" | "console";
    overrideReason?: string;
  }): Approval[];
}

/** Runtime verifier used by the Flagsmith admin client (and the mock) before any mutating call. */
export interface ApprovalGuard {
  /** Verifies and CONSUMES the approval (nonce single-use). Throws ApprovalError on any failure. Logs to the audit sink. */
  consume(approval: Approval | undefined, expected: ApprovalExpectation, clock: Clock): void;
}
