import {
  AmendmentSchema,
  PreRegistrationSchema,
  PreregBodySchema,
  PreregInvalidError,
  PreregLockedError,
  canonicalize,
  type AmendmentChange,
  type PreRegistration,
  type PreregBody,
} from "@expilot/contracts";
import { hashCanonical } from "../hash.js";

/** Paths that identify the experiment: changing them is a new experiment, never an amendment. */
const IMMUTABLE_PATHS = new Set(["schemaVersion", "experimentKey", "flagKey"]);

function isPlain(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function flatten(value: unknown, path: string, out: Map<string, unknown>): void {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(path, []);
    value.forEach((item, i) => flatten(item, path === "" ? String(i) : `${path}.${i}`, out));
  } else if (isPlain(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) out.set(path, {});
    for (const k of keys) {
      if (value[k] !== undefined) flatten(value[k], path === "" ? k : `${path}.${k}`, out);
    }
  } else {
    out.set(path, value);
  }
}

/** Leaf-level diff between two bodies as JSON paths ("guardrails.0.tolerance"). Missing sides are null. */
export function diffBodies(from: PreregBody, to: PreregBody): AmendmentChange[] {
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  flatten(from, "", a);
  flatten(to, "", b);
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  const changes: AmendmentChange[] = [];
  for (const path of paths) {
    const x = a.has(path) ? a.get(path) : null;
    const y = b.has(path) ? b.get(path) : null;
    if (canonicalize(x) !== canonicalize(y)) changes.push({ path, from: x, to: y });
  }
  return changes;
}

/**
 * Pure amendment: validates the replacement body, refuses identity changes, appends an Amendment and moves
 * `lock.currentSha256`. `originalSha256` never changes. Throws if nothing changed.
 */
export function applyAmendment(current: PreRegistration, input: { newBody: PreregBody; by: string; reason: string; at: Date }): PreRegistration {
  const reason = input.reason.trim();
  const by = input.by.trim();
  if (reason === "") throw new PreregInvalidError(["an amendment needs a reason"]);
  if (by === "") throw new PreregInvalidError(["an amendment needs an author"]);
  const parsed = PreregBodySchema.safeParse(input.newBody);
  if (!parsed.success) throw new PreregInvalidError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  const changes = diffBodies(current.body, parsed.data);
  if (changes.length === 0) throw new PreregInvalidError(["the new body is identical to the current one; nothing to amend"]);
  const locked = changes.filter((c) => IMMUTABLE_PATHS.has(c.path));
  if (locked.length > 0) throw new PreregLockedError(`${locked.map((c) => c.path).join(", ")} cannot be amended: that would be a different experiment`);
  const newSha = hashCanonical(parsed.data);
  const amendment = AmendmentSchema.parse({
    index: current.amendments.length + 1,
    at: input.at.toISOString(),
    by,
    reason,
    changes,
    previousSha256: current.lock.currentSha256,
    newSha256: newSha,
  });
  return PreRegistrationSchema.parse({
    body: parsed.data,
    lock: { ...current.lock, currentSha256: newSha },
    amendments: [...current.amendments, amendment],
  });
}
