import { appendFile, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  AUDIT_GENESIS_HASH,
  AuditEventSchema,
  ExpilotError,
  type AuditEvent,
  type AuditInput,
  type AuditLog,
  type AuditVerification,
  type Clock,
} from "@expilot/contracts";
import { hashCanonical, hmacSha256Hex, safeEqualHex } from "../hash.js";
import { redact, type RedactOptions } from "./redact.js";

/** The only thing the audit log needs from the experiment store. */
export interface AuditPathResolver {
  pathFor(experimentKey: string, ...segments: string[]): string;
}

const KEY_RE = /^[-a-zA-Z0-9_]+$/;

type HashInput = Pick<AuditEvent, "seq" | "ts" | "experimentKey" | "type" | "actor" | "data" | "prevHash">;

/** hash = sha256hex(canonicalize({seq, ts, experimentKey, type, actor, data, prevHash})). */
export function computeAuditHash(input: HashInput): string {
  return hashCanonical({
    seq: input.seq,
    ts: input.ts,
    experimentKey: input.experimentKey,
    type: input.type,
    actor: input.actor,
    data: input.data,
    prevHash: input.prevHash,
  });
}

function assertKey(key: string): void {
  if (!KEY_RE.test(key)) throw new ExpilotError(`Invalid experiment key for audit log: ${JSON.stringify(key)}`);
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function parseLine(line: string): AuditEvent {
  return AuditEventSchema.parse(JSON.parse(line));
}

/**
 * Head anchor: experiments/<key>/audit.head holds {count, headHash, mac}. A hash chain only proves what is present, so
 * without an anchor the tail can be cut off (or the whole chain recomputed) and `verify` still says ok. The anchor
 * records how long the chain must be. With `headKey` (a secret kept OUTSIDE experiments/) the anchor is an HMAC, so
 * rewriting the log AND the anchor needs that key too.
 */
interface HeadAnchor {
  count: number;
  headHash: string;
  mac?: string;
}

const anchorMac = (key: string, count: number, headHash: string): string => hmacSha256Hex(key, `expilot-audit-head:${count}:${headHash}`);

const LOCK_RETRY_MS = 20;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

/** Cross-process mutual exclusion for appends (console + CLI at the same time): an O_EXCL lock file, stale locks are broken. */
async function withFileLock<T>(lockPath: string, task: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS) await rm(lockPath, { force: true });
      } catch {
        // the holder released it between our open and stat: retry
      }
      if (Date.now() > deadline) throw new ExpilotError(`Timed out waiting for the audit lock ${lockPath}; another ExPilot process holds it`);
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }
  try {
    return await task();
  } finally {
    await rm(lockPath, { force: true });
  }
}

export interface FileAuditLogOptions extends RedactOptions {
  /** Secret that keys the head anchor's HMAC. Keep it outside the experiments directory. */
  headKey?: string;
}

/**
 * experiments/<key>/audit.jsonl as an append-only sha256 hash chain. Appends are serialised in-process and, across
 * processes, by a lock file. The head anchor (see HeadAnchor) makes tail truncation detectable.
 */
export function createFileAuditLog(store: AuditPathResolver, clock: Clock, options: FileAuditLogOptions = {}): AuditLog {
  const queues = new Map<string, Promise<unknown>>();
  const pathOf = (key: string): string => {
    assertKey(key);
    return store.pathFor(key, "audit.jsonl");
  };
  const headPathOf = (key: string): string => store.pathFor(key, "audit.head");
  const lockPathOf = (key: string): string => store.pathFor(key, "audit.lock");

  async function readAnchor(key: string): Promise<HeadAnchor | null> {
    const text = await readText(headPathOf(key));
    if (text === null) return null;
    try {
      const v = JSON.parse(text) as Partial<HeadAnchor>;
      if (typeof v.count === "number" && typeof v.headHash === "string") return { count: v.count, headHash: v.headHash, ...(typeof v.mac === "string" ? { mac: v.mac } : {}) };
    } catch {
      // fall through: unreadable anchor
    }
    return { count: -1, headHash: "" };
  }

  async function appendNow(input: AuditInput): Promise<AuditEvent> {
    const path = pathOf(input.experimentKey);
    const text = await readText(path);
    let seq = 0;
    let prevHash = AUDIT_GENESIS_HASH;
    if (text !== null) {
      const lines = text.split("\n").filter((l) => l.trim() !== "");
      const last = lines[lines.length - 1];
      if (last !== undefined) {
        let prev: AuditEvent;
        try {
          prev = parseLine(last);
        } catch (e) {
          throw new ExpilotError(`Audit log ${path} is corrupt at its last line; refusing to append`, "EXPILOT_ERROR", { cause: e });
        }
        seq = prev.seq + 1;
        prevHash = prev.hash;
      }
    }
    const data = redact(input.data, options) as Record<string, unknown>;
    const body: HashInput = {
      seq,
      ts: clock.now().toISOString(),
      experimentKey: input.experimentKey,
      type: input.type,
      actor: input.actor,
      data,
      prevHash,
    };
    const event = AuditEventSchema.parse({ ...body, hash: computeAuditHash(body) });
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(event)}\n`, "utf8");
    const anchor: HeadAnchor = {
      count: seq + 1,
      headHash: event.hash,
      ...(options.headKey ? { mac: anchorMac(options.headKey, seq + 1, event.hash) } : {}),
    };
    await writeFile(headPathOf(input.experimentKey), `${JSON.stringify(anchor)}\n`, "utf8");
    return event;
  }

  function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  return {
    async append(input: AuditInput): Promise<AuditEvent> {
      assertKey(input.experimentKey);
      return enqueue(input.experimentKey, () => withFileLock(lockPathOf(input.experimentKey), () => appendNow(input)));
    },

    async read(experimentKey: string): Promise<AuditEvent[]> {
      const path = pathOf(experimentKey);
      await (queues.get(experimentKey) ?? Promise.resolve());
      const text = await readText(path);
      if (text === null) return [];
      return text
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map(parseLine);
    },

    async verify(experimentKey: string): Promise<AuditVerification> {
      const path = pathOf(experimentKey);
      await (queues.get(experimentKey) ?? Promise.resolve());
      if (!(await stat(dirname(path)).then(() => true, () => false))) return { ok: true, count: 0 };
      // Under the append lock, so a concurrent writer in another process cannot show us the log without its new anchor yet.
      return withFileLock(lockPathOf(experimentKey), () => verifyLocked(experimentKey, path));
    },
  };

  async function verifyLocked(experimentKey: string, path: string): Promise<AuditVerification> {
    {
      const text = await readText(path);
      const anchor = await readAnchor(experimentKey);
      if (text === null) {
        return anchor === null || anchor.count === 0
          ? { ok: true, count: 0 }
          : { ok: false, count: 0, reason: `audit.jsonl is missing but the head anchor records ${anchor.count} event(s): the log was deleted` };
      }
      const lines = text.split("\n");
      // Only trailing blank lines are tolerated.
      while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines.pop();
      let prevHash = AUDIT_GENESIS_HASH;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        let event: AuditEvent;
        try {
          event = parseLine(line);
        } catch {
          return { ok: false, count: i, brokenAtSeq: i, reason: `line ${i + 1} is not a valid audit event` };
        }
        if (event.seq !== i) return { ok: false, count: i, brokenAtSeq: i, reason: `expected seq ${i} but found ${event.seq}` };
        if (event.experimentKey !== experimentKey) {
          return { ok: false, count: i, brokenAtSeq: i, reason: `event belongs to experiment ${event.experimentKey}` };
        }
        if (event.prevHash !== prevHash) return { ok: false, count: i, brokenAtSeq: i, reason: "prevHash does not match the previous event" };
        if (computeAuditHash(event) !== event.hash) return { ok: false, count: i, brokenAtSeq: i, reason: "hash does not match event contents" };
        prevHash = event.hash;
      }
      if (lines.length > 0) {
        if (anchor === null) {
          return { ok: false, count: lines.length, reason: "audit.head is missing: the chain cannot be anchored (the tail may have been cut or the log rewritten)" };
        }
        if (anchor.count !== lines.length || anchor.headHash !== prevHash) {
          return {
            ok: false,
            count: lines.length,
            brokenAtSeq: Math.min(Math.max(anchor.count, 0), lines.length),
            reason: `the head anchor records ${anchor.count} event(s) ending in ${anchor.headHash.slice(0, 12)}, but the log has ${lines.length} ending in ${prevHash.slice(0, 12)}: events were removed or replaced`,
          };
        }
        if (options.headKey) {
          if (anchor.mac === undefined || !safeEqualHex(anchor.mac, anchorMac(options.headKey, anchor.count, anchor.headHash))) {
            return { ok: false, count: lines.length, reason: "the head anchor's HMAC is missing or wrong: it was not written by this installation's key" };
          }
        }
      }
      return { ok: true, count: lines.length };
    }
  }
}
