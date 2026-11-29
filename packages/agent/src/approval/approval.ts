import {
  ApprovalError,
  ApprovalSchema,
  canonicalize,
  type Approval,
  type ApprovalExpectation,
  type ApprovalGuard,
  type ApprovalIssuer,
  type AuditSink,
  type Clock,
  type NonceSource,
} from "@expilot/contracts";
import { hmacSha256Hex, safeEqualHex } from "../hash.js";

const MIN_SECRET_LENGTH = 16;
export const DEFAULT_APPROVAL_TTL_SECONDS = 600;
/** Identities that must never appear as the human behind an approval. */
const FORBIDDEN_APPROVERS = new Set(["agent", "llm", "claude", "assistant", "ai", "system", "expilot"]);

type Unsigned = Omit<Approval, "signature">;

function assertSecret(secret: string): void {
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`approval secret must be at least ${MIN_SECRET_LENGTH} characters`);
}

/** HMAC-SHA256 over canonicalize(every Approval field except `signature`). */
export function signApproval(secret: string, unsigned: Unsigned): string {
  assertSecret(secret);
  return hmacSha256Hex(secret, canonicalize(unsigned));
}

export interface ApprovalIssuerOptions {
  /** Seconds an approval stays valid after issue. Default 600. */
  ttlSeconds?: number;
  /** Called with every batch minted, so the service layer can audit `approval.granted`. Never receives signatures in logs unless the caller logs them. */
  onIssue?: (approvals: readonly Approval[]) => void;
}

/**
 * Human-facing layer ONLY. Construct this in apps/cli (after a prompt) and apps/console (after a typed POST).
 * It must never be handed to an LLM tool handler or placed on `ExpilotServices`.
 *
 * Rules enforced here:
 *  - the typed text must be one of `request.acceptedConfirmations` (exact, case-sensitive, no trimming);
 *  - the approver identity may not be an agent-like name;
 *  - Gate 2: typing anything other than the recommended `request.expectedConfirmation` is a decision override and
 *    requires a non-empty `overrideReason`, which is bound into the signed approval;
 *  - one approval (own nonce) per action in the gate.
 */
export function createApprovalIssuer(secret: string, clock: Clock, nonces: NonceSource, options: ApprovalIssuerOptions = {}): ApprovalIssuer {
  assertSecret(secret);
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  return {
    issue({ request, typedConfirmation, approvedBy, channel, overrideReason }): Approval[] {
      if (!request.acceptedConfirmations.includes(typedConfirmation)) {
        throw new ApprovalError("confirmation_mismatch", `Typed confirmation does not match; expected ${JSON.stringify(request.expectedConfirmation)}`);
      }
      if (request.actions.length === 0) throw new ApprovalError("missing", "Gate request authorises no actions");
      const who = approvedBy.trim();
      if (who === "" || FORBIDDEN_APPROVERS.has(who.toLowerCase())) {
        throw new ApprovalError("confirmation_mismatch", "Approver must be a human identity");
      }
      let reason: string | undefined;
      if (overrideReason !== undefined) {
        reason = overrideReason.trim();
        if (reason === "") throw new ApprovalError("confirmation_mismatch", "Override reason must not be empty");
      }
      if (request.gate === "gate2_close" && typedConfirmation !== request.expectedConfirmation && reason === undefined) {
        throw new ApprovalError(
          "confirmation_mismatch",
          `${JSON.stringify(typedConfirmation)} differs from the recommended ${JSON.stringify(request.expectedConfirmation)}; an override reason is required`,
        );
      }
      const issuedAt = clock.now().toISOString();
      const out = request.actions.map((action) => {
        const unsigned: Unsigned = {
          nonce: nonces.next(),
          action,
          target: request.target,
          preregHash: request.preregHash,
          gate: request.gate,
          approvedBy: who,
          channel,
          typedConfirmation,
          ...(reason !== undefined ? { overrideReason: reason } : {}),
          issuedAt,
          ttlSeconds,
        };
        return ApprovalSchema.parse({ ...unsigned, signature: signApproval(secret, unsigned) });
      });
      options.onIssue?.(out);
      return out;
    },
  };
}

export interface ApprovalGuardHandle extends ApprovalGuard {
  /**
   * Resolves once every pending audit write finished. Rejects with the first audit failure (and clears it).
   * `consume` itself is synchronous and never waits on the audit log.
   */
  flush(): Promise<void>;
}

/**
 * Runtime verifier for mutating calls. `consume` checks, in order: presence, schema, HMAC signature, action,
 * target, prereg hash, expiry, single-use nonce. The nonce is burnt only when every other check passed, so a
 * forged or mis-aimed approval cannot invalidate a real one. Verification state is per process.
 * Every outcome is appended to the audit log (`approval.granted` with stage "consumed", or `approval.rejected`);
 * the Approval signature is never logged.
 */
export function createApprovalGuard(secret: string, audit: AuditSink): ApprovalGuardHandle {
  assertSecret(secret);
  const used = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const failures: unknown[] = [];

  const log = (type: "approval.granted" | "approval.rejected", target: string, data: Record<string, unknown>): void => {
    const p: Promise<void> = audit
      .append({ experimentKey: target, type, actor: "system", data })
      .then(
        () => undefined,
        (e: unknown) => {
          failures.push(e);
        },
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  };

  const reject = (approval: unknown, expected: ApprovalExpectation, reason: ApprovalError["reason"]): never => {
    const nonce = typeof (approval as { nonce?: unknown } | undefined)?.nonce === "string" ? (approval as { nonce: string }).nonce : null;
    log("approval.rejected", expected.target, { reason, action: expected.action, target: expected.target, nonce });
    throw new ApprovalError(reason);
  };

  return {
    consume(approval: Approval | undefined, expected: ApprovalExpectation, clock: Clock): void {
      if (approval === undefined || approval === null) return reject(approval, expected, "missing");
      const parsed = ApprovalSchema.safeParse(approval);
      if (!parsed.success) return reject(approval, expected, "bad_signature");
      const a = parsed.data;
      const { signature, ...unsigned } = a;
      if (!safeEqualHex(signature, signApproval(secret, unsigned))) return reject(a, expected, "bad_signature");
      if (a.action !== expected.action) return reject(a, expected, "action_mismatch");
      if (a.target !== expected.target) return reject(a, expected, "target_mismatch");
      if (a.preregHash !== expected.preregHash) return reject(a, expected, "prereg_hash_mismatch");
      const expiresAt = Date.parse(a.issuedAt) + a.ttlSeconds * 1000;
      if (clock.now().getTime() > expiresAt) return reject(a, expected, "expired");
      if (used.has(a.nonce)) return reject(a, expected, "nonce_reused");
      used.add(a.nonce);
      log("approval.granted", expected.target, {
        stage: "consumed",
        action: a.action,
        target: a.target,
        nonce: a.nonce,
        gate: a.gate,
        approvedBy: a.approvedBy,
        channel: a.channel,
        typedConfirmation: a.typedConfirmation,
        overrideReason: a.overrideReason ?? null,
        preregHash: a.preregHash,
      });
    },

    async flush(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
      const first = failures.shift();
      failures.length = 0;
      if (first !== undefined) throw first;
    },
  };
}
