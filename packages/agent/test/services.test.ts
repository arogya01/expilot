import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ApprovalError, PreregInvalidError, PreregLockedError, type FlagsmithAdmin, type PreregBody, type RepoScan } from "@expilot/contracts";
import { applyAmendment, createApprovalPool, createFileExperimentStore, diffBodies, lockPrereg, runPreflight, verifyPreregLock } from "../src/index.js";
import { demoBody, fakeClock, tempDir } from "./helpers.js";

describe("diffBodies / applyAmendment", () => {
  it("reports leaf-level JSON paths and nothing else", async () => {
    const a = await demoBody();
    const b: PreregBody = { ...a, minDurationHours: 72, guardrails: a.guardrails.map((g, i) => (i === 0 ? { ...g, tolerance: 0.1 } : g)) };
    expect(diffBodies(a, b)).toEqual([
      { path: "guardrails.0.tolerance", from: a.guardrails[0]?.tolerance, to: 0.1 },
      { path: "minDurationHours", from: a.minDurationHours, to: 72 },
    ]);
    expect(diffBodies(a, a)).toEqual([]);
  });

  it("moves currentSha256, keeps originalSha256, and the new lock still verifies", async () => {
    const body = await demoBody();
    const locked = lockPrereg(body, new Date("2026-11-26T10:00:00Z"));
    const next = applyAmendment(locked, { newBody: { ...body, minDurationHours: 48 }, by: "ana", reason: "two full days", at: new Date("2026-11-26T11:00:00Z") });
    expect(next.lock.originalSha256).toBe(locked.lock.originalSha256);
    expect(next.lock.currentSha256).not.toBe(locked.lock.currentSha256);
    expect(verifyPreregLock(next)).toBe(true);
    expect(next.amendments).toHaveLength(1);
    expect(next.amendments[0]).toMatchObject({ index: 1, previousSha256: locked.lock.currentSha256, newSha256: next.lock.currentSha256 });
    const again = applyAmendment(next, { newBody: { ...body, minDurationHours: 24 }, by: "ana", reason: "shorter", at: new Date("2026-11-26T12:00:00Z") });
    expect(again.amendments.map((a) => a.index)).toEqual([1, 2]);
    expect(again.amendments[1]?.previousSha256).toBe(next.lock.currentSha256);
  });

  it("rejects identical bodies, empty reasons, invalid bodies and identity changes", async () => {
    const body = await demoBody();
    const locked = lockPrereg(body, new Date());
    const at = new Date();
    expect(() => applyAmendment(locked, { newBody: body, by: "a", reason: "x", at })).toThrow(PreregInvalidError);
    expect(() => applyAmendment(locked, { newBody: { ...body, minDurationHours: 1 }, by: "a", reason: "  ", at })).toThrow(/needs a reason/);
    expect(() => applyAmendment(locked, { newBody: { ...body, winThreshold: 2 }, by: "a", reason: "x", at })).toThrow(PreregInvalidError);
    expect(() => applyAmendment(locked, { newBody: { ...body, flagKey: "other_flag" }, by: "a", reason: "x", at })).toThrow(PreregLockedError);
  });
});

describe("approval pool", () => {
  it("hands out one approval per use and fails loudly when it runs out", async () => {
    const mk = (action: string, gate = "gate1_launch", target = "k") => ({ action, gate, target, nonce: `n-${Math.random()}` }) as never;
    const pool = createApprovalPool([mk("mv_option.create"), mk("mv_option.create"), mk("experiment.start")], { gate: "gate1_launch", target: "k" });
    pool.take("mv_option.create");
    pool.take("mv_option.create");
    expect(() => pool.take("mv_option.create")).toThrow(ApprovalError);
    expect(pool.unused()).toBe(1);
    expect(() => createApprovalPool([mk("experiment.complete", "gate2_close")], { gate: "gate1_launch", target: "k" })).toThrow(ApprovalError);
    expect(() => createApprovalPool([mk("experiment.start", "gate1_launch", "other")], { gate: "gate1_launch", target: "k" })).toThrow(/targets "other"/);
  });
});

describe("file experiment store", () => {
  it("round-trips prereg and state, lists only real experiments, and rejects unsafe keys", async () => {
    const dir = await tempDir();
    const store = createFileExperimentStore(dir);
    const body = await demoBody();
    const prereg = lockPrereg(body, new Date("2026-11-26T10:00:00Z"));
    expect(await store.listKeys()).toEqual([]);
    expect(await store.exists(body.experimentKey)).toBe(false);
    await store.writePrereg(body.experimentKey, prereg);
    await store.writeState(body.experimentKey, {
      experimentKey: body.experimentKey,
      lifecycle: "locked",
      repoRoot: null,
      flagsmith: null,
      launchedAt: null,
      lastRefreshRequestedAt: null,
      lastReadoutAt: null,
      simulationRuns: [],
      closed: null,
    });
    expect(await store.listKeys()).toEqual([body.experimentKey]);
    expect(await store.readPrereg(body.experimentKey)).toEqual(prereg);
    expect((await store.readState(body.experimentKey)).lifecycle).toBe("locked");
    expect(await store.latestReadout(body.experimentKey)).toBeNull();
    expect(() => store.pathFor("../escape")).toThrow(/Invalid experiment key/);
    await writeFile(store.pathFor(body.experimentKey, "state.json"), "{not json");
    await expect(store.readState(body.experimentKey)).rejects.toThrow(/not valid JSON/);
    await writeFile(store.pathFor(body.experimentKey, "state.json"), JSON.stringify({ lifecycle: "launched" }));
    await expect(store.readState(body.experimentKey)).rejects.toThrow();
  });
});

describe("preflight", () => {
  const scanOf = (over: Partial<RepoScan> = {}): RepoScan => ({
    root: "/repo",
    scannedFiles: 3,
    sdks: [{ name: "@flagsmith/flagsmith", declared: "12.6.0", resolved: "12.6.0", file: "package.json", meetsMinimum: true }],
    eventsUrls: [{ file: "a.ts", line: 3, value: "http://h/api/", envVar: null, ok: true }],
    trackedEvents: [
      { event: "checkout_completed", file: "a.ts", line: 9 },
      { event: "refund_requested", file: "b.ts", line: 4 },
    ],
    flagUsages: [{ flagKey: "checkout_cta_copy", file: "a.ts", line: 5, call: "useExperiment", variationLiterals: ["complete_secure_checkout"] }],
    ...over,
  });
  const admin = (over: Partial<Record<keyof FlagsmithAdmin, unknown>> = {}): FlagsmithAdmin =>
    ({
      listWarehouseConnections: async () => [{ id: 1, warehouse_type: "postgres", status: "connected", config: { source: "flagsmith_database" } }],
      findFeature: async () => null,
      findExperiment: async () => null,
      listMvOptions: async () => [],
      ...over,
    }) as unknown as FlagsmithAdmin;

  async function run(scan: RepoScan | null, a: FlagsmithAdmin = admin(), selfHosted = true) {
    const prereg = await demoBody();
    return runPreflight({ prereg, scan, admin: a, clock: fakeClock(), knownExperimentId: null, selfHosted });
  }
  const status = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.find((c) => c.id === id);

  it("passes a healthy repo", async () => {
    const r = await run(scanOf());
    expect(r.passed).toBe(true);
    expect(r.checks.filter((c) => c.status === "fail")).toEqual([]);
  });

  it("blocks when there is no warehouse connection", async () => {
    const r = await run(scanOf(), admin({ listWarehouseConnections: async () => [] }));
    expect(r.passed).toBe(false);
    expect(status(r, "warehouse_connection")).toMatchObject({ status: "fail", blocking: true });
  });

  it("warns (self-hosted only) when the warehouse is not the Flagsmith-database mode, because /api/ would reject the events", async () => {
    const snowflake = admin({ listWarehouseConnections: async () => [{ id: 2, warehouse_type: "snowflake", status: "connected", config: { account: "x" } }] });
    const warn = await run(scanOf(), snowflake, true);
    expect(status(warn, "warehouse_connection")).toMatchObject({ status: "warn", blocking: false, detail: expect.stringContaining("flagsmith_database") });
    expect(warn.passed).toBe(true);
    const cloud = await run(scanOf(), snowflake, false);
    expect(status(cloud, "warehouse_connection")?.status).toBe("pass");
  });

  it("blocks the /api/v1/ events URL mistake and a too-old SDK", async () => {
    const r = await run(
      scanOf({
        eventsUrls: [{ file: "a.ts", line: 3, value: "http://h/api/v1/", envVar: null, ok: false }],
        sdks: [{ name: "@flagsmith/nodejs", declared: "9.0.3", resolved: "9.0.3", file: "package.json", meetsMinimum: false }],
      }),
    );
    expect(r.passed).toBe(false);
    expect(status(r, "events_url")).toMatchObject({ status: "fail", remediation: expect.stringContaining("http://h/api/") });
    expect(status(r, "sdk_version")?.status).toBe("fail");
  });

  it("blocks variation keys that differ from the prereg and metric events that are not tracked (case-sensitive)", async () => {
    const r = await run(
      scanOf({
        flagUsages: [{ flagKey: "checkout_cta_copy", file: "a.ts", line: 5, call: "useExperiment", variationLiterals: ["buy_now_v2"] }],
        trackedEvents: [{ event: "Checkout_Completed", file: "a.ts", line: 9 }],
      }),
    );
    expect(status(r, "variation_keys_match")).toMatchObject({ status: "fail", blocking: true });
    const events = status(r, "metric_events_tracked");
    expect(events?.status).toBe("fail");
    expect(events?.detail).toContain("case-sensitive");
    expect(events?.detail).toContain("refund_requested");
  });

  it("warns (never blocks) on an unresolvable events URL, and skips code checks without a repo", async () => {
    const warn = await run(scanOf({ eventsUrls: [{ file: "a.ts", line: 1, value: null, envVar: "EVENTS", ok: null }] }));
    expect(status(warn, "events_url")?.status).toBe("warn");
    expect(warn.passed).toBe(true);
    const none = await run(null);
    expect(none.checks.filter((c) => c.status === "skip").map((c) => c.id).sort()).toEqual(["events_url", "flag_used_in_code", "metric_events_tracked", "sdk_version", "variation_keys_match"]);
    expect(none.passed).toBe(true);
  });

  it("warns when an unknown experiment already occupies the feature", async () => {
    const existing = { id: 77, status: "running", name: "x", feature: 1 };
    const detail = { id: 77, metrics: [{ metric_name: "Completed checkouts" }] };
    const r = await run(scanOf(), admin({ findExperiment: async () => existing, getExperiment: async () => detail }));
    expect(status(r, "experiment_slot_free")).toMatchObject({ status: "warn" });
    expect(status(r, "primary_metric_first")?.status).toBe("pass");
  });
});
