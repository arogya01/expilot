import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalize, type NonceSource } from "@expilot/contracts";

/** sha256 hex of the UTF-8 bytes of `text`. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Every hash in ExPilot is sha256Hex(canonicalize(x)). */
export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

export function hmacSha256Hex(secret: string, text: string): string {
  return createHmac("sha256", secret).update(text, "utf8").digest("hex");
}

/** Constant-time comparison of two hex strings (false on length mismatch). */
export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** Production nonce source: 128 random bits as hex (32 chars). Tests inject their own. */
export function createRandomNonceSource(): NonceSource {
  return { next: () => randomBytes(16).toString("hex") };
}

/** A fresh per-process approval secret (shared by issuer and guard inside one runtime, never persisted). */
export function createApprovalSecret(): string {
  return randomBytes(32).toString("hex");
}
