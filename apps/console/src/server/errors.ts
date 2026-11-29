import { ZodError } from "zod";
import { ApprovalError, DecisionConflictError, ExpilotError, PreflightBlockedError } from "@expilot/contracts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An error that already knows its HTTP shape. */
export class HttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly details: unknown;
  constructor(status: ContentfulStatusCode, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export interface ErrorResponse {
  status: ContentfulStatusCode;
  body: ErrorBody;
}

const body = (code: string, message: string, details?: unknown): ErrorBody => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/**
 * Maps any thrown value to an HTTP response. Only ExpilotError messages (which never carry credentials) and our
 * own HttpErrors reach the client verbatim; anything unknown becomes a generic 500.
 */
export function toErrorResponse(err: unknown): ErrorResponse {
  if (err instanceof HttpError) return { status: err.status, body: body(err.code, err.message, err.details) };
  if (err instanceof ZodError) {
    return { status: 400, body: body("BAD_REQUEST", err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")) };
  }
  if (err instanceof ApprovalError) {
    // A wrong or missing typed confirmation is a client mistake (400); every other failure is a refusal (403).
    const status: ContentfulStatusCode = err.reason === "confirmation_mismatch" || err.reason === "missing" ? 400 : 403;
    return { status, body: body("APPROVAL_REJECTED", err.message, { reason: err.reason }) };
  }
  if (err instanceof DecisionConflictError) return { status: 409, body: body("DECISION_CONFLICT", err.message) };
  if (err instanceof PreflightBlockedError) {
    return { status: 409, body: body("PREFLIGHT_BLOCKED", err.message, { failedCheckIds: err.failedCheckIds }) };
  }
  if (err instanceof ExpilotError) {
    const retry = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    switch (err.code) {
      case "COOLDOWN":
        return { status: 429, body: body("COOLDOWN", err.message, { retryAfterSeconds: typeof retry === "number" ? retry : null }) };
      case "PREREG_INVALID":
        return { status: 422, body: body("PREREG_INVALID", err.message, { issues: (err as { issues?: unknown }).issues }) };
      case "PREREG_LOCKED":
        return { status: 409, body: body("PREREG_LOCKED", err.message) };
      case "CONTRACT":
      case "FLAGSMITH_API":
        return { status: 502, body: body(err.code, err.message) };
      default:
        return { status: 500, body: body(err.code, err.message) };
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/ENOENT|no such experiment|not found/i.test(msg)) return { status: 404, body: body("NOT_FOUND", "Experiment or file not found") };
  return { status: 500, body: body("INTERNAL", "Internal error") };
}
