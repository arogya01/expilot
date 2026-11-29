/** Error types shared across packages. Every error carries a stable machine `code`. */

export type ExpilotErrorCode =
  | "EXPILOT_ERROR"
  | "COOLDOWN"
  | "APPROVAL"
  | "CONTRACT"
  | "FLAGSMITH_API"
  | "PREFLIGHT_BLOCKED"
  | "DECISION_CONFLICT"
  | "PREREG_INVALID"
  | "PREREG_LOCKED";

export class ExpilotError extends Error {
  readonly code: ExpilotErrorCode;
  constructor(message: string, code: ExpilotErrorCode = "EXPILOT_ERROR", options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Flagsmith answered 429 to results/refresh/ (or ExPilot's local cooldown tracker refused to call). */
export class CooldownError extends ExpilotError {
  /** Seconds until a refresh is allowed again (from Retry-After, or computed from the local tracker). */
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number, message?: string) {
    super(message ?? `Results refresh is on cooldown; retry in ${retryAfterSeconds}s`, "COOLDOWN");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type ApprovalFailureReason =
  | "missing"
  | "bad_signature"
  | "nonce_reused"
  | "action_mismatch"
  | "target_mismatch"
  | "prereg_hash_mismatch"
  | "confirmation_mismatch"
  | "expired";

/** A mutating call was attempted without a valid Approval. */
export class ApprovalError extends ExpilotError {
  readonly reason: ApprovalFailureReason;
  constructor(reason: ApprovalFailureReason, message?: string) {
    super(message ?? `Approval rejected: ${reason}`, "APPROVAL");
    this.reason = reason;
  }
}

/** A Flagsmith response (or an input to it) violated docs/flagsmith-contract.md. */
export class ContractError extends ExpilotError {
  readonly endpoint: string | undefined;
  readonly details: unknown;
  constructor(message: string, info?: { endpoint?: string; details?: unknown; cause?: unknown }) {
    super(message, "CONTRACT", info?.cause === undefined ? undefined : { cause: info.cause });
    this.endpoint = info?.endpoint;
    this.details = info?.details;
  }
}

/** Non-2xx Flagsmith response that is not a CooldownError. Never carries credentials. */
export class FlagsmithApiError extends ExpilotError {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  constructor(info: { status: number; method: string; path: string; body?: unknown; message?: string }) {
    super(info.message ?? `Flagsmith ${info.method} ${info.path} failed with ${info.status}`, "FLAGSMITH_API");
    this.status = info.status;
    this.method = info.method;
    this.path = info.path;
    this.body = info.body;
  }
}

/** launch refused because a blocking preflight check failed. */
export class PreflightBlockedError extends ExpilotError {
  readonly failedCheckIds: string[];
  constructor(failedCheckIds: string[]) {
    super(`Preflight blocked launch: ${failedCheckIds.join(", ")}`, "PREFLIGHT_BLOCKED");
    this.failedCheckIds = failedCheckIds;
  }
}

/** close refused: chosen rollout contradicts the Decision and no --override reason was given. */
export class DecisionConflictError extends ExpilotError {
  constructor(message: string) {
    super(message, "DECISION_CONFLICT");
  }
}

export class PreregInvalidError extends ExpilotError {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Pre-registration invalid: ${issues.join("; ")}`, "PREREG_INVALID");
    this.issues = issues;
  }
}

/** A locked prereg was changed without going through the amendment path. */
export class PreregLockedError extends ExpilotError {
  constructor(message: string) {
    super(message, "PREREG_LOCKED");
  }
}
