import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEMO_HYPOTHESIS, createRuntime, loadConfig, parseEffectSpec } from "@expilot/agent";
import { ApprovalError, DecisionConflictError, type AuditEvent, type PreregBody } from "@expilot/contracts";
import { defaultDemoRepo } from "../src/demo.js";
import { runCli } from "../src/main.js";
import { capture, testCtx, tmpDir } from "./helpers.js";

const LONG = 120_000;
const repo = defaultDemoRepo();

const tmp = (): Promise<string> => tmpDir();

async function plan(dir: string): Promise<{ code: number; key: string }> {
  const cap = capture();
  const code = await runCli(["plan", DEMO_HYPOTHESIS, "--repo", repo, "--experiments-dir", dir, "--json"], testCtx(cap));
  const doc = JSON.parse(cap.out.join("\n")) as { prereg: { body: { experimentKey: string } } };
  return { code, key: doc.prereg.body.experimentKey };
}

describe("cli: --json and plan", () => {
  it("prints exactly one JSON document on stdout, with no colour codes, and locks the prereg", async () => {
    const dir = await tmp();
    const cap = capture();
    const code = await runCli(["plan", DEMO_HYPOTHESIS, "--repo", repo, "--experiments-dir", dir, "--json"], testCtx(cap));
    expect(code).toBe(0);
    expect(cap.out).toHaveLength(1);
    const doc = JSON.parse(cap.out[0] ?? "") as { prereg: { body: PreregBody; lock: { currentSha256: string } }; scan: { trackedEvents: unknown[] } };
    expect(doc.prereg.body.flagKey).toBe("checkout_cta_copy");
    expect(doc.prereg.lock.currentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.scan.trackedEvents.length).toBeGreaterThan(0);
    expect(cap.out[0]).not.toContain("\u001b");
    const onDisk = JSON.parse(await readFile(join(dir, "checkout_cta_copy", "prereg.json"), "utf8")) as { lock: { currentSha256: string } };
    expect(onDisk.lock.currentSha256).toBe(doc.prereg.lock.currentSha256);
  });

  it("refuses to re-plan an existing experiment instead of overwriting the locked prereg", async () => {
    const dir = await tmp();
    expect((await plan(dir)).code).toBe(0);
    const cap = capture();
    const code = await runCli(["plan", DEMO_HYPOTHESIS, "--repo", repo, "--experiments-dir", dir, "--json"], testCtx(cap));
    expect(code).toBe(1);
    expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ error: { code: "PREREG_LOCKED" } });
  });

  it("reports errors as JSON on stdout with a non-zero exit code", async () => {
    const dir = await tmp();
    const cap = capture();
    const code = await runCli(["status", "does_not_exist", "--experiments-dir", dir, "--json"], testCtx(cap));
    expect(code).toBe(1);
    expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ error: { message: expect.stringContaining("not found") } });
  });
});

describe("cli: gates cannot be bypassed", () => {
  it("launch without a human at a terminal does nothing (stdin is not a TTY)", async () => {
    const dir = await tmp();
    const { key } = await plan(dir);
    const cap = capture();
    // the REAL interactive prompter: vitest's stdin is not a TTY, so it must refuse
    const ctx = testCtx(cap, { prompter: (await import("../src/prompt.js")).createInteractivePrompter() });
    const code = await runCli(["launch", key, "--experiments-dir", dir], ctx);
    expect(code).toBe(4);
    expect(cap.text()).toMatch(/interactive terminal/);
    const audit = (await readFile(join(dir, key, "audit.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditEvent);
    expect(audit.some((e) => e.type === "experiment.launched")).toBe(false);
    expect(audit.some((e) => e.type === "approval.granted")).toBe(false);
    const state = JSON.parse(await readFile(join(dir, key, "state.json"), "utf8")) as { lifecycle: string };
    expect(state.lifecycle).toBe("locked");
  });

  it("--yes is refused against live Flagsmith before any call is made", async () => {
    const dir = await tmp();
    const cap = capture();
    const env = {
      EXPILOT_FLAGSMITH: "live",
      FLAGSMITH_API_URL: "http://127.0.0.1:9/api/v1/",
      FLAGSMITH_ORG_API_KEY: "org-key-not-real-0000",
      FLAGSMITH_ENVIRONMENT_KEY: "env-key-not-real-0000",
      FLAGSMITH_PROJECT_ID: "1",
    };
    for (const cmd of [["launch", "any_key"], ["close", "any_key", "control"]]) {
      const code = await runCli([...cmd, "--yes", "--experiments-dir", dir, "--json"], testCtx(cap, { env }));
      expect(code).toBe(2);
    }
    expect(cap.text()).toContain("YES_REFUSED");
    expect(cap.text()).not.toContain("org-key-not-real-0000");
  });

  it("mock mode is in-process, so a later command says so instead of misreporting", async () => {
    const dir = await tmp();
    const { key } = await plan(dir);
    const cap = capture();
    expect(await runCli(["launch", key, "--yes", "--experiments-dir", dir], testCtx(cap))).toBe(0);
    expect(cap.text()).toContain("[mock --yes] human typed:");
    const cap2 = capture();
    const code = await runCli(["simulate", key, "--effect", "complete_secure_checkout:+30%", "--users", "50", "--experiments-dir", dir], testCtx(cap2));
    expect(code).toBe(2);
    expect(cap2.text()).toContain("in-process");
  }, LONG);
});

describe("cli: pre-registration lock", () => {
  it("records amendments in the audit log and refuses a silent edit of prereg.json", async () => {
    const dir = await tmp();
    const { key } = await plan(dir);
    const preregPath = join(dir, key, "prereg.json");
    const original = JSON.parse(await readFile(preregPath, "utf8")) as { body: PreregBody; lock: { currentSha256: string } };

    const bodyFile = join(dir, "new-body.json");
    await writeFile(bodyFile, JSON.stringify({ ...original.body, minDurationHours: 48 }));
    const cap = capture();
    expect(await runCli(["amend", key, "--file", bodyFile, "--reason", "run two full days", "--by", "ana", "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(0);
    const amended = JSON.parse(cap.out.join("\n")) as { lock: { currentSha256: string; originalSha256: string }; amendments: { by: string; changes: { path: string; from: unknown; to: unknown }[] }[] };
    expect(amended.lock.currentSha256).not.toBe(original.lock.currentSha256);
    expect(amended.lock.originalSha256).toBe(original.lock.currentSha256);
    expect(amended.amendments[0]).toMatchObject({ by: "ana", changes: [{ path: "minDurationHours", from: original.body.minDurationHours, to: 48 }] });
    const events = (await readFile(join(dir, key, "audit.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditEvent);
    expect(events.find((e) => e.type === "prereg.amended")?.data).toMatchObject({ by: "ana", reason: "run two full days" });

    // an identical body is not an amendment
    const cap2 = capture();
    expect(await runCli(["amend", key, "--file", bodyFile, "--reason", "again", "--experiments-dir", dir, "--json"], testCtx(cap2))).toBe(1);

    // editing the file by hand is caught the next time anything loads it
    const current = JSON.parse(await readFile(preregPath, "utf8")) as { body: PreregBody };
    current.body.winThreshold = 0.6;
    await writeFile(preregPath, JSON.stringify(current));
    const cap3 = capture();
    expect(await runCli(["preflight", key, "--experiments-dir", dir, "--json"], testCtx(cap3))).toBe(1);
    expect(JSON.parse(cap3.out.join("\n"))).toMatchObject({ error: { code: "PREREG_LOCKED" } });
  });
});

describe("cli: audit verify", () => {
  it("passes on an intact chain and fails (exit 1) when an event is edited", async () => {
    const dir = await tmp();
    const { key } = await plan(dir);
    const cap = capture();
    expect(await runCli(["audit", "verify", key, "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(0);
    expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ ok: true, count: 3 });

    const path = join(dir, key, "audit.jsonl");
    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    const forged = JSON.parse(lines[2] ?? "{}") as AuditEvent;
    forged.data = { ...forged.data, sha256: "f".repeat(64) };
    lines[2] = JSON.stringify(forged);
    await writeFile(path, `${lines.join("\n")}\n`);
    const cap2 = capture();
    expect(await runCli(["audit", "verify", key, "--experiments-dir", dir, "--json"], testCtx(cap2))).toBe(1);
    expect(JSON.parse(cap2.out.join("\n"))).toMatchObject({ ok: false, brokenAtSeq: 2 });
  });
});

describe("close: Gate 2 against the decision", () => {
  it(
    "refuses a contradicting choice without an override reason, and logs the override when one is given",
    async () => {
      const dir = await tmp();
      const rt = await createRuntime(loadConfig({ EXPILOT_FLAGSMITH: "mock", EXPILOT_LLM: "mock", EXPILOT_EXPERIMENTS_DIR: dir }), { cooldownSeconds: 0, pollIntervalSeconds: 0.05 });
      try {
        const svc = rt.services;
        const key = (await svc.plan({ hypothesis: DEMO_HYPOTHESIS, repoPath: repo })).prereg.body.experimentKey;
        const dossier = await svc.prepareLaunch(key);
        if (!dossier.gate) throw new Error("preflight should pass for the fixture");
        await svc.launch(key, rt.human.issuer.issue({ request: dossier.gate, typedConfirmation: key, approvedBy: "ana", channel: "cli" }));
        await svc.simulate({ experimentKey: key, users: 3000, effects: parseEffectSpec("complete_secure_checkout:+30%", "checkout_completed") });
        const readout = await svc.readout(key);
        expect(readout.decision.kind).toBe("SHIP");

        // keeping control against a SHIP: the issuer itself wants an override reason
        const close = await svc.prepareClose(key, "control");
        expect(close.requiresOverride).toBe(true);
        expect(() => rt.human.issuer.issue({ request: close.gate, typedConfirmation: "control", approvedBy: "ana", channel: "cli" })).toThrow(ApprovalError);

        // a rogue caller that lies about the recommended key still cannot get past the service check
        const lying = { ...close.gate, expectedConfirmation: "control" };
        const sneaky = rt.human.issuer.issue({ request: lying, typedConfirmation: "control", approvedBy: "ana", channel: "cli" });
        await expect(svc.close(key, "control", sneaky)).rejects.toBeInstanceOf(DecisionConflictError);
        expect((await svc.get(key)).state.lifecycle).toBe("launched");

        // with a reason it goes through, and the reason is on the approval, the state and the audit log
        const approved = rt.human.issuer.issue({ request: close.gate, typedConfirmation: "control", approvedBy: "ana", channel: "cli", overrideReason: "legal wants the old copy until Q3" });
        const result = await svc.close(key, "control", approved);
        expect(result.state.closed).toMatchObject({ chosenKey: "control", decisionKind: "SHIP", overrideReason: "legal wants the old copy until Q3" });
        const events = await svc.audit(key);
        expect(events.find((e) => e.type === "override.used")?.data).toMatchObject({ reason: "legal wants the old copy until Q3", decisionKind: "SHIP", chosenKey: "control" });
        expect(rt.mock?.state.experiments[0]?.rolloutDecision).toBe("control");
        expect((await svc.auditVerify(key)).ok).toBe(true);

        // an approval is single-use and bound to one experiment: it cannot close twice
        await expect(svc.close(key, "control", approved)).rejects.toThrow(/already closed/);
      } finally {
        await rt.close();
      }
    },
    LONG,
  );

  it("a wrong typed key mints nothing, and a launch missing an approval fails before sending that call", async () => {
    const dir = await tmp();
    const rt = await createRuntime(loadConfig({ EXPILOT_FLAGSMITH: "mock", EXPILOT_LLM: "mock", EXPILOT_EXPERIMENTS_DIR: dir }), { cooldownSeconds: 0 });
    try {
      const key = (await rt.services.plan({ hypothesis: DEMO_HYPOTHESIS, repoPath: repo })).prereg.body.experimentKey;
      const dossier = await rt.services.prepareLaunch(key);
      if (!dossier.gate) throw new Error("gate expected");
      expect(() => rt.human.issuer.issue({ request: dossier.gate!, typedConfirmation: "checkout_cta", approvedBy: "ana", channel: "cli" })).toThrow(ApprovalError);
      const approvals = rt.human.issuer.issue({ request: dossier.gate, typedConfirmation: key, approvedBy: "ana", channel: "cli" });
      // drop one approval: launch must fail before sending that mutation, never silently proceed
      await expect(rt.services.launch(key, approvals.filter((a) => a.action !== "experiment.start"))).rejects.toBeInstanceOf(ApprovalError);
    } finally {
      await rt.close();
    }
  }, LONG);
});
