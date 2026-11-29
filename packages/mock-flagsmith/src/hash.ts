import { createHash } from "node:crypto";

/**
 * Deterministic bucketing in [0, 1). Flagsmith's own bucketing algorithm was not read (contract: UNVERIFIED),
 * so the mock uses sha256 over the joined parts. Independent salts give independent draws.
 */
export function bucketFraction(...parts: Array<string | number>): number {
  const digest = createHash("sha256").update(parts.join(":")).digest();
  const high = digest.readUIntBE(0, 6); // 48 bits
  return high / 2 ** 48;
}
