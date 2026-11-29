import type { AuditEvent, PreRegistration } from "@expilot/contracts";

/**
 * The lock in prereg.json is self-attesting: body, hash and amendments all sit in one editable file, so a hand edit that
 * recomputes the hash passes `verifyPreregLock`. This cross-checks the file against the audit chain, which is anchored
 * (see createFileAuditLog) and so cannot be rewritten as easily:
 *   - the audit `prereg.locked` hash equals `lock.originalSha256`;
 *   - the amendment records link previous -> new hashes starting from the original and ending at `lock.currentSha256`;
 *   - the audit `prereg.amended` events carry exactly the same new hashes, in order.
 * Returns human-readable problems; an empty array means the file and the audit chain agree.
 */
export function preregAuditProblems(prereg: PreRegistration, events: readonly AuditEvent[]): string[] {
  const problems: string[] = [];
  const locked = events.find((e) => e.type === "prereg.locked");
  if (!locked) {
    problems.push("the audit log has no prereg.locked record");
  } else if (locked.data["sha256"] !== prereg.lock.originalSha256) {
    problems.push("lock.originalSha256 differs from the hash recorded in the audit log when the pre-registration was locked");
  }

  let expected = prereg.lock.originalSha256;
  prereg.amendments.forEach((a, i) => {
    if (a.index !== i + 1) problems.push(`amendment ${i + 1} has index ${a.index}`);
    if (a.previousSha256 !== expected) problems.push(`amendment ${a.index} does not follow the previous hash`);
    expected = a.newSha256;
  });
  if (expected !== prereg.lock.currentSha256) problems.push("lock.currentSha256 is not the result of the recorded amendments");

  const audited = events.filter((e) => e.type === "prereg.amended").map((e) => e.data["newSha256"]);
  const recorded = prereg.amendments.map((a) => a.newSha256);
  if (audited.length !== recorded.length || audited.some((h, i) => h !== recorded[i])) {
    problems.push(`prereg.json records ${recorded.length} amendment(s) but the audit log records ${audited.length}, or their hashes differ`);
  }
  return problems;
}
