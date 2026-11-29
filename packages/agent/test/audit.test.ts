import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUDIT_GENESIS_HASH } from "@expilot/contracts";
import { createFileAuditLog, computeAuditHash } from "../src/audit/fileAuditLog.js";
import { redact } from "../src/audit/redact.js";
import { sha256Hex } from "../src/hash.js";
import { fakeClock, tempDir } from "./helpers.js";

async function setup() {
  const dir = await tempDir();
  const store = { pathFor: (key: string, ...seg: string[]) => join(dir, key, ...seg) };
  const clock = fakeClock();
  const log = createFileAuditLog(store, clock, { secrets: ["super-secret-env-key"] });
  const file = join(dir, "exp1", "audit.jsonl");
  return { dir, log, clock, file };
}

describe("sha256Hex", () => {
  it("matches the known vector for 'abc'", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("file audit log", () => {
  it("chains events: genesis link, contiguous seq, verifiable", async () => {
    const { log, clock } = await setup();
    const a = await log.append({ experimentKey: "exp1", type: "prereg.drafted", actor: "agent", data: { n: 1 } });
    clock.set("2026-11-26T10:05:00.000Z");
    const b = await log.append({ experimentKey: "exp1", type: "prereg.locked", actor: "system", data: { n: 2 } });
    expect(a.seq).toBe(0);
    expect(a.prevHash).toBe(AUDIT_GENESIS_HASH);
    expect(b.seq).toBe(1);
    expect(b.prevHash).toBe(a.hash);
    expect(b.ts).toBe("2026-11-26T10:05:00.000Z");
    expect(computeAuditHash(b)).toBe(b.hash);
    expect(await log.verify("exp1")).toEqual({ ok: true, count: 2 });
    expect((await log.read("exp1")).map((e) => e.type)).toEqual(["prereg.drafted", "prereg.locked"]);
  });

  it("verifies an experiment with no log as empty and ok", async () => {
    const { log } = await setup();
    expect(await log.verify("exp1")).toEqual({ ok: true, count: 0 });
    expect(await log.read("exp1")).toEqual([]);
  });

  it("serialises concurrent appends into a contiguous chain", async () => {
    const { log } = await setup();
    await Promise.all(Array.from({ length: 25 }, (_, i) => log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: { i } })));
    const events = await log.read("exp1");
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(await log.verify("exp1")).toEqual({ ok: true, count: 25 });
  });

  it("detects a tampered payload and reports the first broken seq", async () => {
    const { log, file } = await setup();
    for (let i = 0; i < 4; i++) await log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: { i } });
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    lines[2] = (lines[2] ?? "").replace('"i":2', '"i":99');
    await writeFile(file, `${lines.join("\n")}\n`);
    const v = await log.verify("exp1");
    expect(v.ok).toBe(false);
    expect(v.brokenAtSeq).toBe(2);
    expect(v.reason).toMatch(/hash/);
  });

  it("detects a deleted middle event, a reordered pair, and a rewritten-then-rehashed event", async () => {
    const { log, file } = await setup();
    for (let i = 0; i < 4; i++) await log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: { i } });
    const original = (await readFile(file, "utf8")).trim().split("\n");

    await writeFile(file, `${[original[0], original[2], original[3]].join("\n")}\n`);
    expect((await log.verify("exp1")).brokenAtSeq).toBe(1);

    await writeFile(file, `${[original[0], original[2], original[1], original[3]].join("\n")}\n`);
    expect((await log.verify("exp1")).ok).toBe(false);

    // An attacker who recomputes event 1's own hash still breaks the link from event 2.
    const e1 = JSON.parse(original[1] ?? "{}");
    e1.data = { i: 777 };
    const { hash: _h, ...body } = e1;
    e1.hash = computeAuditHash(body);
    await writeFile(file, `${[original[0], JSON.stringify(e1), original[2], original[3]].join("\n")}\n`);
    expect((await log.verify("exp1")).brokenAtSeq).toBe(2);
  });

  it("detects a truncated tail, a deleted log and a fully recomputed chain via the head anchor (review minor)", async () => {
    const dir = await tempDir();
    const store = { pathFor: (key: string, ...seg: string[]) => join(dir, key, ...seg) };
    const log = createFileAuditLog(store, fakeClock(), { headKey: "k".repeat(40) });
    for (let i = 0; i < 5; i++) await log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: { i } });
    const file = join(dir, "exp1", "audit.jsonl");
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(await log.verify("exp1")).toEqual({ ok: true, count: 5 });

    // 1. cut the last two lines: the chain is still internally valid, the anchor is not
    await writeFile(file, `${lines.slice(0, 3).join("\n")}\n`);
    const cut = await log.verify("exp1");
    expect(cut.ok).toBe(false);
    expect(cut.reason).toMatch(/head anchor records 5 event\(s\)/);

    // 2. an attacker who also rewrites audit.head without the key cannot forge the HMAC
    const head = join(dir, "exp1", "audit.head");
    const last = JSON.parse(lines[2] ?? "{}") as { hash: string };
    await writeFile(head, `${JSON.stringify({ count: 3, headHash: last.hash })}\n`);
    const forged = await log.verify("exp1");
    expect(forged.ok).toBe(false);
    expect(forged.reason).toMatch(/HMAC/);

    // 3. the same forgery is accepted by an installation WITHOUT a key (documented limit), a missing anchor never is
    const keyless = createFileAuditLog(store, fakeClock());
    expect((await keyless.verify("exp1")).ok).toBe(true);
    await rm(head);
    const noHead = await keyless.verify("exp1");
    expect(noHead.ok).toBe(false);
    expect(noHead.reason).toMatch(/audit.head is missing/);

    // 4. deleting the log while the anchor stays
    await writeFile(head, `${JSON.stringify({ count: 3, headHash: last.hash })}\n`);
    await rm(file);
    expect((await keyless.verify("exp1")).ok).toBe(false);
  });

  it("two log instances (two processes) appending to one experiment never fork the chain (file lock)", async () => {
    const dir = await tempDir();
    const store = { pathFor: (key: string, ...seg: string[]) => join(dir, key, ...seg) };
    const a = createFileAuditLog(store, fakeClock());
    const b = createFileAuditLog(store, fakeClock());
    await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? a : b).append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: { i } })));
    expect(await a.verify("exp1")).toEqual({ ok: true, count: 30 });
    expect((await b.read("exp1")).map((e) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it("reports a malformed line instead of throwing, and refuses to append to a corrupt log", async () => {
    const { log, file } = await setup();
    await log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: {} });
    await writeFile(file, `${await readFile(file, "utf8")}{not json\n`);
    const v = await log.verify("exp1");
    expect(v.ok).toBe(false);
    expect(v.brokenAtSeq).toBe(1);
    await expect(log.append({ experimentKey: "exp1", type: "watch.tick", actor: "agent", data: {} })).rejects.toThrow(/corrupt/);
  });

  it("rejects experiment keys that could escape the experiments directory", async () => {
    const { log } = await setup();
    await expect(log.append({ experimentKey: "../evil", type: "watch.tick", actor: "agent", data: {} })).rejects.toThrow(/Invalid experiment key/);
    await expect(log.verify("a/b")).rejects.toThrow(/Invalid experiment key/);
  });

  it("redacts API keys, authorization, signatures and literal runtime secrets before hashing and writing", async () => {
    const { log, file } = await setup();
    await log.append({
      experimentKey: "exp1",
      type: "flagsmith.call",
      actor: "system",
      data: {
        headers: { Authorization: "Api-Key abc123", "X-Environment-Key": "envkey" },
        orgApiKey: "k",
        signature: "f".repeat(64),
        note: "calling with Api-Key zzz and Bearer qqq, also super-secret-env-key and sk-ant-api03-abcdef",
        ok: 1,
      },
    });
    const text = await readFile(file, "utf8");
    for (const leak of ["abc123", "envkey", "zzz", "qqq", "super-secret-env-key", "sk-ant-api03-abcdef", "f".repeat(64)]) expect(text).not.toContain(leak);
    expect(text).toContain("[REDACTED]");
    expect(await log.verify("exp1")).toEqual({ ok: true, count: 1 });
  });
});

describe("redact", () => {
  it("normalises to JSON-safe data and leaves benign keys alone", () => {
    expect(redact({ a: undefined, b: Number.NaN, inputTokens: 5, nested: [{ token: "x", tokens: 3 }] })).toEqual({
      b: null,
      inputTokens: 5,
      nested: [{ token: "[REDACTED]", tokens: 3 }],
    });
  });
});
