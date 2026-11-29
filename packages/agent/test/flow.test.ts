import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalError, DecisionConflictError, ExpilotError, PreregLockedError, type AuditEvent, type SimulationResult } from "@expilot/contracts";
import { parseEffectSpec } from "@expilot/simulator";
import { hashCanonical } from "../src/hash.js";
import { amendmentDisclosure, staleResultReasons } from "../src/services/services.js";
import { KEY, WINNER, buildFlow, planAndLaunch, type Flow } from "./flow-helpers.js";

const LONG = 120_000;
const flows: Flow[] = [];
const flow = async (...a: Parameters<typeof buildFlow>): Promise<Flow> => {
  const f = await buildFlow(...a);
  flows.push(f);
  return f;
};
afterEach(async () => {
  await Promise.all(flows.splice(0).map((f) => f.close()));
});

const WIN = parseEffectSpec(`${WINNER}:+60%`, "checkout_completed");
const eventsOf = async (f: Flow, key: string, type: AuditEvent["type"]): Promise<AuditEvent[]> => (await f.audit.read(key)).filter((e) => e.type === type);

describe("prereg lock is bound to the audit chain (review major)", () => {
  it(
    "a body edit with a RECOMPUTED hash is caught; an honest amendment still works",
    async () => {
      const f = await flow();
      const plan = await f.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." });
      const key = plan.prereg.body.experimentKey;
      const path = join(f.dir, key, "prereg.json");
      const file = JSON.parse(await readFile(path, "utf8")) as { body: { winThreshold: number }; lock: { currentSha256: string } };
      file.body.winThreshold = 0.6;
      file.lock.currentSha256 = hashCanonical(file.body); // what the old check could not see
      await writeFile(path, JSON.stringify(file));
      await expect(f.svc.prepareLaunch(key)).rejects.toBeInstanceOf(PreregLockedError);
      await expect(f.svc.prepareLaunch(key)).rejects.toThrow(/disagrees with the audit log/);
    },
    LONG,
  );

  it(
    "the same forgery fails when the amendments array is rewritten to match, because the audit log has no such amendment",
    async () => {
      const f = await flow();
      const key = (await f.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." })).prereg.body.experimentKey;
      const path = join(f.dir, key, "prereg.json");
      const file = JSON.parse(await readFile(path, "utf8")) as { body: Record<string, unknown>; lock: { currentSha256: string; originalSha256: string }; amendments: unknown[] };
      const before = file.lock.currentSha256;
      file.body["winThreshold"] = 0.6;
      const after = hashCanonical(file.body);
      file.lock.currentSha256 = after;
      file.amendments = [{ index: 1, at: new Date().toISOString(), by: "mallory", reason: "looks legit", changes: [{ path: "winThreshold", from: 0.95, to: 0.6 }], previousSha256: before, newSha256: after }];
      await writeFile(path, JSON.stringify(file));
      await expect(f.svc.prepareLaunch(key)).rejects.toThrow(/audit log/);
      // and an honest amend on an intact file is accepted
      const intact = await flow();
      const k2 = (await intact.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." })).prereg.body.experimentKey;
      const body = (await intact.svc.get(k2)).prereg.body;
      await intact.svc.amend({ experimentKey: k2, by: "ana", reason: "longer run", newBody: { ...body, minDurationHours: 48 } });
      await expect(intact.svc.preflight(k2)).resolves.toBeDefined();
    },
    LONG,
  );

  it(
    "a tampered audit log (truncated tail) blocks every service call on the experiment",
    async () => {
      const f = await flow();
      const key = (await f.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." })).prereg.body.experimentKey;
      const path = join(f.dir, key, "audit.jsonl");
      const lines = (await readFile(path, "utf8")).trim().split("\n");
      await writeFile(path, `${lines.slice(0, -1).join("\n")}\n`);
      await expect(f.svc.preflight(key)).rejects.toThrow(/audit trail .* failed verification/);
    },
    LONG,
  );
});

describe("amend after launch is a human gate and is disclosed (review major)", () => {
  it(
    "before launch it needs no gate; after launch it needs a typed gate_amend approval, is attributed to the approver and shows at Gate 2 and in the memo",
    async () => {
      const f = await flow();
      const plan = await f.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." });
      const k0 = plan.prereg.body.experimentKey;
      const b0 = plan.prereg.body;
      const pre = await f.svc.prepareAmend({ experimentKey: k0, by: "ana", reason: "tighten", newBody: { ...b0, minDurationHours: 12 } });
      expect(pre.required).toBe(false);
      await f.svc.amend({ experimentKey: k0, by: "ana", reason: "tighten", newBody: { ...b0, minDurationHours: 12 } });

      const g = await flow();
      const key = await planAndLaunch(g);
      const body = (await g.svc.get(key)).prereg.body;
      const relaxed = { ...body, winThreshold: 0.6 };
      const input = { experimentKey: key, by: "claude-code", reason: "we are impatient", newBody: relaxed };

      await expect(g.svc.amend(input)).rejects.toBeInstanceOf(ApprovalError); // no approvals at all
      const dossier = await g.svc.prepareAmend(input);
      expect(dossier.required).toBe(true);
      expect(dossier.gate).toMatchObject({ gate: "gate_amend", actions: ["prereg.amend"], expectedConfirmation: key });
      expect(dossier.summary.join("\n")).toMatch(/winThreshold: 0.95 -> 0.6/);
      expect(() => g.approve(dossier.gate!, "wrong")).toThrow(ApprovalError);
      await expect(g.svc.amend({ ...input, approvals: g.approve(dossier.gate!, key) })).resolves.toBeDefined();

      const amended = (await eventsOf(g, key, "prereg.amended")).at(-1)!;
      expect(amended.data).toMatchObject({ gated: true, approvedBy: "ana", by: "ana", afterLaunch: true });
      // approvals are single use and bound to the prereg hash they were issued for: replaying them fails
      const stale = g.approve(dossier.gate!, key);
      await expect(g.svc.amend({ ...input, newBody: { ...relaxed, winThreshold: 0.7 }, approvals: stale })).rejects.toBeInstanceOf(ApprovalError);
      const fresh = await g.svc.prepareAmend({ ...input, newBody: { ...relaxed, winThreshold: 0.7 } });
      const approvals = g.approve(fresh.gate!, key);
      await g.svc.amend({ ...input, newBody: { ...relaxed, winThreshold: 0.7 }, approvals });
      await expect(g.svc.amend({ ...input, newBody: { ...relaxed, winThreshold: 0.8 }, approvals })).rejects.toBeInstanceOf(ApprovalError);

      // disclosed where the human decides, and in every later memo
      await g.svc.simulate({ experimentKey: key, users: 300, effects: WIN });
      const readout = await g.svc.readout(key);
      expect(readout.memo.caveats.join(" ")).toMatch(/amended after launch.*winThreshold/);
      const close = await g.svc.prepareClose(key, "control");
      expect(close.summary.join("\n")).toMatch(/AMENDMENTS \(2\)/);
      expect(close.summary.join("\n")).toMatch(/AFTER launch/);
      expect(close.summary.join("\n")).toMatch(/winThreshold: 0\.95 -> 0\.6/);
      expect(readout.preregHash).toBe((await g.svc.get(key)).prereg.lock.currentSha256);
    },
    LONG,
  );

  it("amendmentDisclosure lists only post-launch amendments and only paths", () => {
    const prereg = { amendments: [{ at: "2026-01-01T00:00:00.000Z", changes: [{ path: "minDurationHours" }] }, { at: "2026-01-03T00:00:00.000Z", changes: [{ path: "winThreshold" }, { path: "guardrails.0.tolerance" }] }] };
    const state = { launchedAt: "2026-01-02T00:00:00.000Z" };
    const lines = amendmentDisclosure(prereg as never, state as never);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("winThreshold, guardrails.0.tolerance");
    expect(lines[0]).not.toContain("minDurationHours");
    expect(amendmentDisclosure({ amendments: [] } as never, state as never)).toEqual([]);
  });
});

describe("simulate: events URL, delivery and the live-environment gate", () => {
  it(
    "refuses a wrong events URL before sending anything (v1 suffix) and does not taint the experiment",
    async () => {
      const f = await flow({ eventsApiUrl: (m) => `${m.url}/api/v1/` });
      const key = await planAndLaunch(f);
      await expect(f.svc.simulate({ experimentKey: key, users: 50, effects: WIN })).rejects.toThrow(/FLAGSMITH_EVENTS_URL is wrong.*\/api\/v1\/v1\/events|FLAGSMITH_EVENTS_URL is wrong/);
      expect((await f.svc.get(key)).state.simulationRuns).toEqual([]);
      expect(f.mock.state.events).toHaveLength(0);
    },
    LONG,
  );

  it(
    "flushed:true is not delivery: when the server stored nothing the run FAILS and is still recorded as simulated",
    async () => {
      const ghost = async (): Promise<SimulationResult> => ({
        experimentKey: KEY,
        seed: 1,
        identitiesRequested: 100,
        exposedByVariant: { control: 50, [WINNER]: 50 },
        notExposed: 0,
        conversionsByVariantAndEvent: {},
        byPersona: {},
        flushed: true,
        simulated: true,
        durationMs: 1,
      });
      const f = await flow({ simulator: { run: ghost } });
      const key = await planAndLaunch(f);
      await expect(f.svc.simulate({ experimentKey: key, users: 100, effects: WIN })).rejects.toThrow(/NOT delivered: the server stored 0 of at least 100/);
      expect((await f.svc.get(key)).state.simulationRuns).toHaveLength(1); // honesty: tainted
      const logged = (await eventsOf(f, key, "simulation.run"))[0]!;
      expect(logged.data).toMatchObject({ flushCompleted: true, delivery: { verified: false, expectedAtLeast: 100 } });
    },
    LONG,
  );

  it(
    "a real run reports delivery.verified = true with before/after counts",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      const r = await f.svc.simulate({ experimentKey: key, users: 200, effects: WIN });
      expect(r.delivery).toMatchObject({ verified: true, eventsBefore: 0 });
      expect(r.delivery!.eventsAfter!).toBeGreaterThanOrEqual(r.delivery!.expectedAtLeast);
    },
    LONG,
  );

  it(
    "against LIVE Flagsmith simulate needs a typed gate_simulate approval for this experiment",
    async () => {
      const f = await flow({ live: true });
      const key = await planAndLaunch(f);
      const dossier = await f.svc.prepareSimulate(key);
      expect(dossier.required).toBe(true);
      expect(dossier.gate).toMatchObject({ gate: "gate_simulate", actions: ["simulate.live"] });
      await expect(f.svc.simulate({ experimentKey: key, users: 50, effects: WIN })).rejects.toBeInstanceOf(ApprovalError);
      expect((await f.svc.get(key)).state.simulationRuns).toEqual([]);
      expect(() => f.approve(dossier.gate!, "something_else")).toThrow(ApprovalError);
      // an approval from another gate cannot be used here
      const body = (await f.svc.get(key)).prereg.body;
      const amend = await f.svc.prepareAmend({ experimentKey: key, by: "ana", reason: "x", newBody: { ...body, minDurationHours: 5 } });
      await expect(f.svc.simulate({ experimentKey: key, users: 50, effects: WIN, approvals: f.approve(amend.gate!) })).rejects.toBeInstanceOf(ApprovalError);
      const ok = await f.svc.simulate({ experimentKey: key, users: 100, effects: WIN, approvals: f.approve(dossier.gate!, key) });
      expect(ok.simulated).toBe(true);
      expect((await eventsOf(f, key, "simulation.run"))[0]!.data).toMatchObject({ live: true });
    },
    LONG,
  );

  it(
    "against the mock there is no gate",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      expect(await f.svc.prepareSimulate(key)).toMatchObject({ required: false, gate: null });
    },
    LONG,
  );
});

describe("readout freshness (review minor)", () => {
  it("staleResultReasons: pending refresh newer than as_of, or older than the maximum age", () => {
    const now = new Date("2026-11-27T12:00:00.000Z");
    const base = { is_final: false, payload: { srm_p_value: null, metrics: [] } };
    expect(staleResultReasons({ ...base, as_of: "2026-11-27T11:59:00.000Z", refresh_requested_at: "2026-11-27T11:58:00.000Z" } as never, now, 300)).toEqual([]);
    expect(staleResultReasons({ ...base, as_of: "2026-11-27T11:50:00.000Z", refresh_requested_at: "2026-11-27T11:58:00.000Z" } as never, now, 300)[0]).toMatch(/older than the refresh requested/);
    expect(staleResultReasons({ ...base, as_of: "2026-11-27T11:00:00.000Z", refresh_requested_at: null } as never, now, 300)[0]).toMatch(/more than 20 minutes old/);
    expect(staleResultReasons({ ...base, as_of: null, refresh_requested_at: null } as never, now, 300)[0]).toMatch(/no as_of/);
  });

  it(
    "a refresh that has not finished leaves the old payload: the readout is KEEP_RUNNING / STALE_RESULTS, never a terminal decision",
    async () => {
      const f = await flow({ computeDelayMs: 30_000 });
      const key = await planAndLaunch(f);
      await f.svc.simulate({ experimentKey: key, users: 400, effects: WIN });
      const first = await f.svc.readout(key);
      expect(first.decision.rule).not.toBe("STALE_RESULTS");
      f.clock.advance(301_000);
      const stale = await f.svc.readout(key, { waitForFresh: false });
      expect(stale.refresh).toBe("requested");
      expect(stale.decision).toMatchObject({ kind: "KEEP_RUNNING", rule: "STALE_RESULTS", terminal: false, allowedCloseKeys: [] });
      expect(stale.decision.reasons.join(" ")).toMatch(/older than the refresh requested/);
      // closing against stale data needs an override: nothing is allowed
      const dossier = await f.svc.prepareClose(key, "control");
      expect(dossier.requiresOverride).toBe(true);
    },
    LONG,
  );
});

describe("Gate 2 decides on current data (review major, two findings)", () => {
  it(
    "a stored readout older than the reuse window is retaken; a fresh one is reused",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      await f.svc.simulate({ experimentKey: key, users: 300, effects: WIN });
      await f.svc.readout(key);
      const count = async () => (await eventsOf(f, key, "readout.computed")).length;
      expect(await count()).toBe(1);
      await f.svc.prepareClose(key, "control");
      expect(await count()).toBe(1); // reused: younger than 60 s
      f.clock.advance(120_000);
      const d = await f.svc.prepareClose(key, "control");
      expect(await count()).toBe(2); // retaken (cooldown-aware: reads Flagsmith's cached results)
      expect(d.summary.join("\n")).toMatch(/Readout taken .*; Flagsmith data as of/);
    },
    LONG,
  );

  it(
    "an amendment invalidates the stored readout: close takes a new one under the new hash",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      await f.svc.simulate({ experimentKey: key, users: 300, effects: WIN });
      const before = await f.svc.readout(key);
      const body = (await f.svc.get(key)).prereg.body;
      const dossier = await f.svc.prepareAmend({ experimentKey: key, by: "ana", reason: "stricter", newBody: { ...body, winThreshold: 0.99 } });
      await f.svc.amend({ experimentKey: key, by: "ana", reason: "stricter", newBody: { ...body, winThreshold: 0.99 }, approvals: f.approve(dossier.gate!) });
      const close = await f.svc.prepareClose(key, "control");
      expect(close.readout.preregHash).not.toBe(before.preregHash);
      expect(close.readout.preregHash).toBe((await f.svc.get(key)).prereg.lock.currentSha256);
    },
    LONG,
  );

  it(
    "live Flagsmith + simulated data: rolling out needs an override reason even when it matches the decision",
    async () => {
      const f = await flow({ live: true });
      const key = await planAndLaunch(f);
      const sim = await f.svc.prepareSimulate(key);
      await f.svc.simulate({ experimentKey: key, users: 4000, effects: parseEffectSpec(`${WINNER}:+80%`, "checkout_completed"), approvals: f.approve(sim.gate!) });
      const readout = await f.svc.readout(key);
      expect(readout.decision.dataLabel).toBe("simulated");
      const target = readout.decision.allowedCloseKeys[0] ?? "control";
      const dossier = await f.svc.prepareClose(key, target);
      expect(dossier.requiresOverride).toBe(true);
      expect(dossier.summary.join("\n")).toMatch(/LIVE Flagsmith and the data is SIMULATED/);
      await expect(f.svc.close(key, target, f.approve(dossier.gate, target))).rejects.toBeInstanceOf(DecisionConflictError);
      const done = await f.svc.close(key, target, f.approve(dossier.gate, target, "demo environment, throwaway"));
      expect(done.state.lifecycle).toBe("closed");
      expect((await eventsOf(f, key, "override.used"))[0]!.data).toMatchObject({ simulatedLive: true });
    },
    LONG,
  );
});

describe("after close", () => {
  it(
    "a readout requests the final refresh once the cooldown allows, then reports final results and stops refreshing; close says it is pending",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      await f.svc.simulate({ experimentKey: key, users: 400, effects: WIN });
      const readout = await f.svc.readout(key);
      const target = readout.decision.allowedCloseKeys[0] ?? "control";
      const dossier = await f.svc.prepareClose(key, target);
      const closed = await f.svc.close(key, target, f.approve(dossier.gate, target, dossier.requiresOverride ? "demo run" : undefined));
      expect(closed.notes?.join(" ")).toMatch(/NOT final yet/);
      f.clock.advance(301_000);
      const final = await f.svc.readout(key);
      expect(final.refresh).toBe("requested");
      expect(final.results.isFinal).toBe(true);
      const again = await f.svc.readout(key);
      expect(again.refresh).toBe("not_requested");
      expect(again.results.isFinal).toBe(true);
    },
    LONG,
  );

  it(
    "cleanup for a variation other than the one rolled out needs an override reason (logged); the audit and watch commands fail fast on unknown or unlaunched experiments",
    async () => {
      const f = await flow();
      const key = await planAndLaunch(f);
      await f.svc.simulate({ experimentKey: key, users: 400, effects: WIN });
      const readout = await f.svc.readout(key);
      const target = readout.decision.allowedCloseKeys[0] ?? "control";
      const other = target === "control" ? WINNER : "control";
      const dossier = await f.svc.prepareClose(key, target);
      await f.svc.close(key, target, f.approve(dossier.gate, target, dossier.requiresOverride ? "demo run" : undefined));
      await expect(f.svc.cleanup(key, other)).rejects.toBeInstanceOf(DecisionConflictError);
      await expect(f.svc.cleanup(key, other)).rejects.toThrow(/disagree with production/);
      await expect(f.svc.cleanup(key, other, { overrideReason: "reviewing the alternative" })).resolves.toBeDefined();
      expect((await eventsOf(f, key, "override.used")).some((e) => e.data["action"] === "cleanup")).toBe(true);
      await expect(f.svc.cleanup(key, target)).resolves.toBeDefined();
      // closed experiment: watch refuses up front
      await expect(f.svc.watch(key)[Symbol.asyncIterator]().next()).rejects.toThrow(/already closed/);
    },
    LONG,
  );

  it("audit and auditVerify of an unknown experiment are errors, not an empty OK", async () => {
    const f = await flow();
    await expect(f.svc.auditVerify("nope")).rejects.toBeInstanceOf(ExpilotError);
    await expect(f.svc.audit("nope")).rejects.toThrow(/does not exist/);
  });

  it("watch on an experiment that was never launched fails fast instead of retrying", async () => {
    const f = await flow();
    const key = (await f.svc.plan({ hypothesis: "Changing the checkout button copy will increase completed checkouts a lot." })).prereg.body.experimentKey;
    await expect(f.svc.watch(key)[Symbol.asyncIterator]().next()).rejects.toThrow(/is not launched/);
  });
});
