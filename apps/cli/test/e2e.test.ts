import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashCanonical, type Runtime } from "@expilot/agent";
import type { AuditEvent, FlagsmithCallRecord } from "@expilot/contracts";
import { runDemo, type DemoResult } from "../src/demo.js";
import { makeOut } from "../src/output.js";
import { capture, fixtureGitCopy, plain, sh, testCtx, tmpDir } from "./helpers.js";

const LONG = 120_000;

async function run(scenario: "ship" | "rollback"): Promise<{ result: DemoResult; rt: Runtime; text: string; events: AuditEvent[] }> {
  const cap = capture();
  const ctx = testCtx(cap);
  let runtime: Runtime | null = null;
  const result = await runDemo(ctx, makeOut(ctx, false), { scenario, users: 3000, experimentsDir: await tmpDir("expilot-demo-") }, { onRuntime: (r) => (runtime = r) });
  if (runtime === null) throw new Error("runtime hook not called");
  const events = (await readFile(join(result.experimentsDir, result.experimentKey, "audit.jsonl"), "utf8"))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as AuditEvent);
  return { result, rt: runtime, text: cap.text(), events };
}

const flagsmithCalls = (events: AuditEvent[]): FlagsmithCallRecord[] => events.filter((e) => e.type === "flagsmith.call").map((e) => e.data as unknown as FlagsmithCallRecord);

describe("demo end to end: strong effect -> SHIP", () => {
  it(
    "locks the prereg, gates launch on the typed flag key, runs real-SDK traffic, ships, completes with the contract payload and a patch that applies",
    async () => {
      const { result, rt, text, events } = await run("ship");
      const key = result.experimentKey;
      const dir = join(result.experimentsDir, key);
      const mock = rt.mock;
      if (mock === null) throw new Error("expected the in-process mock");

      // 1. prereg locked: the file on disk hashes to its lock, and the lock is in the audit log
      const prereg = JSON.parse(await readFile(join(dir, "prereg.json"), "utf8")) as { body: unknown; lock: { originalSha256: string; currentSha256: string } };
      expect(prereg.lock.currentSha256).toBe(hashCanonical(prereg.body));
      expect(prereg.lock.originalSha256).toBe(result.preregSha256);
      const locked = events.find((e) => e.type === "prereg.locked");
      expect(locked?.data["sha256"]).toBe(result.preregSha256);
      expect(events.findIndex((e) => e.type === "prereg.locked")).toBeLessThan(events.findIndex((e) => e.type === "experiment.launched"));

      // 2. Gate 1 approval is logged: typed flag key, human actor, one consumed approval per Flagsmith mutation
      expect(text).toContain(`[demo] human typed: ${key}`);
      const received = events.find((e) => e.type === "approval.granted" && e.data["gate"] === "gate1_launch" && e.data["stage"] === "received");
      expect(received?.actor).toBe("human");
      expect(received?.data["typedConfirmation"]).toBe(key);
      expect(received?.data["approvedBy"]).toBe("test-human");
      const consumed = events.filter((e) => e.type === "approval.granted" && e.data["stage"] === "consumed" && e.data["gate"] === "gate1_launch");
      expect(consumed.map((e) => e.data["action"]).sort()).toEqual(
        ["experiment.create", "experiment.start", "feature.create", "metric.create", "metric.create", "mv_option.create"].sort(),
      );
      expect(new Set(consumed.map((e) => e.data["nonce"])).size).toBe(consumed.length);
      expect(events.findIndex((e) => e.type === "gate.presented")).toBeLessThan(events.indexOf(received as AuditEvent));

      // 3. the experiment was started in the mock (and later completed)
      const exp = mock.state.experiments[0];
      expect(exp?.name).toBe(key);
      expect(exp?.startedAt).not.toBeNull();
      const startCall = flagsmithCalls(events).find((c) => c.method === "POST" && c.path.endsWith(`/${exp?.id}/start/`));
      expect(startCall?.status).toBe(200);
      expect(result.launch.steps.at(-1)).toMatchObject({ description: "start experiment", disposition: "created" });

      // 4. simulated events were counted: SDK exposures == mock events == the readout's identities
      const exposed = Object.values(result.simulation.exposedByVariant).reduce((a, b) => a + b, 0);
      expect(exposed).toBe(3000);
      expect(mock.state.events.filter((e) => e.event === "$flag_exposure")).toHaveLength(exposed);
      expect(result.readout.results.identitiesByArm).toEqual(result.simulation.exposedByVariant);
      expect(result.readout.results.dataLabel).toBe("simulated");
      const primaryEvent = "checkout_completed";
      for (const arm of result.readout.report.primary.arms) {
        expect(arm.conversions).toBe(result.simulation.conversionsByVariantAndEvent[arm.variantKey]?.[primaryEvent]);
      }
      // every simulated identity carries simulated=true
      expect(mock.state.identities.size).toBe(3000);
      expect([...mock.state.identities.values()].every((i) => i.traits["simulated"] === true)).toBe(true);

      // 5. decision
      expect(result.decision.kind).toBe("SHIP");
      expect(result.decision.winner).toBe("complete_secure_checkout");
      expect(result.refusedAttempt).toBeNull();

      // 6. close called complete/ with the contract payload (option INTEGER id, not the key)
      const optionId = (JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { flagsmith: { mvOptionIds: Record<string, number> } }).flagsmith.mvOptionIds["complete_secure_checkout"];
      expect(optionId).toBeTypeOf("number");
      expect(exp?.status).toBe("completed");
      expect(exp?.rolloutDecision).toBe("variant");
      expect(exp?.rolloutVariant).toBe(optionId);
      const complete = flagsmithCalls(events).find((c) => c.path.endsWith("/complete/"));
      expect(complete?.requestBody).toEqual({ rollout_decision: "variant", rollout_variant: optionId });
      const closedAt = events.findIndex((e) => e.type === "experiment.closed");
      expect(closedAt).toBeGreaterThan(events.findIndex((e) => e.type === "decision.made"));
      expect(events.some((e) => e.type === "approval.granted" && e.data["gate"] === "gate2_close" && e.data["stage"] === "consumed" && e.data["typedConfirmation"] === "complete_secure_checkout")).toBe(true);
      expect(result.close.state.closed).toMatchObject({ chosenKey: "complete_secure_checkout", decisionKind: "SHIP", overrideReason: null });
      // after complete/, results were refreshed once more so they can become final (the demo waited out its 1s cooldown)
      expect(events.find((e) => e.type === "experiment.closed")?.data["finalResultsRefresh"]).toBe("requested");

      // 7. cleanup.patch exists and really applies to a git copy of the fixture
      const patchPath = join(dir, "cleanup.patch");
      const patch = await readFile(patchPath, "utf8");
      expect(patch).toContain("diff --git");
      expect(result.close.cleanup?.patchPath).toBe(patchPath);
      expect(result.close.cleanup?.validation.gitApplyCheck.ok).toBe(true);
      expect(result.close.nextCommands.some((c) => c.startsWith("git apply"))).toBe(true);
      const repo = await fixtureGitCopy();
      await sh("git", ["apply", "--check", patchPath], { cwd: repo });
      await sh("git", ["apply", patchPath], { cwd: repo });
      const buttons = await readFile(join(repo, "src/components/CheckoutButton.tsx"), "utf8");
      expect(buttons).not.toContain("useExperiment");
      expect(buttons).toContain("Complete secure checkout");

      // 8. the audit chain verifies, and every event we saw is in it
      expect(result.audit.verification).toEqual({ ok: true, count: events.length });
      expect(result.audit.types).toEqual(events.map((e) => e.type));
      for (const type of ["prereg.drafted", "prereg.locked", "preflight.run", "gate.presented", "experiment.launched", "simulation.run", "readout.computed", "decision.made", "memo.generated", "experiment.closed", "cleanup.generated", "watch.tick"]) {
        expect(result.audit.types).toContain(type);
      }
      // no secrets in anything written or printed
      const auditText = await readFile(join(dir, "audit.jsonl"), "utf8");
      for (const secret of [mock.orgApiKey, mock.environmentKey, mock.serverKey]) {
        expect(auditText).not.toContain(secret);
        expect(text).not.toContain(secret);
      }
      expect(auditText).not.toContain("signature");
    },
    LONG,
  );
});

describe("demo end to end: harmful guardrail -> ROLL_BACK", () => {
  it(
    "rolls back despite a primary win, refuses to ship against the decision, and completes with control",
    async () => {
      const { result, rt, text, events } = await run("rollback");
      const mock = rt.mock;
      if (mock === null) throw new Error("expected the in-process mock");

      // the primary metric won, the guardrail did not: the pre-registered precedence picks ROLL_BACK
      expect(result.readout.report.primary.comparisons[0]?.pBeatsControl).toBeGreaterThan(0.95);
      expect(result.decision.kind).toBe("ROLL_BACK");
      expect(result.decision.rule).toBe("GUARDRAIL_HARM");
      expect(result.decision.allowedCloseKeys).toEqual(["control"]);
      expect(result.readout.report.guardrails[0]?.breached).toBe(true);

      // Gate 2 refused the contradicting choice before anything was typed or sent
      expect(result.refusedAttempt?.chosenKey).toBe("complete_secure_checkout");
      expect(result.refusedAttempt?.message).toMatch(/contradicts the decision ROLL_BACK/);
      expect(text).toContain("REFUSED");
      expect(flagsmithCalls(events).filter((c) => c.path.endsWith("/complete/"))).toHaveLength(1);

      // complete/ was called with control and no variant id
      const exp = mock.state.experiments[0];
      expect(exp?.status).toBe("completed");
      expect(exp?.rolloutDecision).toBe("control");
      expect(exp?.rolloutVariant).toBeNull();
      expect(flagsmithCalls(events).find((c) => c.path.endsWith("/complete/"))?.requestBody).toEqual({ rollout_decision: "control" });
      expect(result.close.state.closed?.chosenKey).toBe("control");
      expect(result.close.state.closed?.overrideReason).toBeNull();

      // the control patch also exists and applies
      const patchPath = join(result.experimentsDir, result.experimentKey, "cleanup.patch");
      const repo = await fixtureGitCopy();
      await sh("git", ["apply", "--check", patchPath], { cwd: repo });
      const patched = (await sh("git", ["apply", patchPath], { cwd: repo })) && (await readFile(join(repo, "src/components/CheckoutButton.tsx"), "utf8"));
      expect(patched).toContain("Buy now");

      expect(result.audit.verification.ok).toBe(true);
      expect(plain(text)).toContain("DECISION: ROLL_BACK");
    },
    LONG,
  );
});
