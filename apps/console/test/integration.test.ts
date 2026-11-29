import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_HYPOTHESIS, createRuntime, loadConfig, type Runtime } from "@expilot/agent";
import { createConsoleApp, TOKEN_HEADER } from "../src/server/app.js";

/**
 * Real wiring: createRuntime (in-process mock Flagsmith + mock LLM), the real @flagsmith/nodejs SDK driving simulated
 * traffic, and the console API in front. No network beyond loopback, no keys.
 */
const TOKEN = "integration-token-0123456789";
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../demo/checkout-app");
const KEY = "checkout_cta_copy";
const WINNER = "complete_secure_checkout";

let runtime: Runtime;
let experimentsDirToRemove = "";
let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;

beforeAll(async () => {
  const experimentsDir = await mkdtemp(join(tmpdir(), "expilot-console-it-"));
  experimentsDirToRemove = experimentsDir;
  runtime = await createRuntime(loadConfig({ EXPILOT_FLAGSMITH: "mock", EXPILOT_LLM: "mock", EXPILOT_EXPERIMENTS_DIR: experimentsDir }));
  const app = createConsoleApp({ runtime, csrfToken: TOKEN, loginCode: "integration-login-0123456789", defaultApprover: "ada" });
  const cookie = ((await app.request("http://127.0.0.1:4317/login?code=integration-login-0123456789")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  call = async (method, path, body) => {
    const res = await app.request(`http://127.0.0.1:4317${path}`, {
      method,
      headers: { [TOKEN_HEADER]: TOKEN, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
}, 60_000);

afterAll(async () => {
  await runtime?.close();
  if (experimentsDirToRemove) await rm(experimentsDirToRemove, { recursive: true, force: true });
});

describe("console over the real runtime", () => {
  it("gates are enforced end to end and the full loop completes", async () => {
    const planned = await call("POST", "/api/experiments", { hypothesis: DEMO_HYPOTHESIS, repoPath: repo });
    expect(planned.status).toBe(201);
    expect(planned.json.prereg.body.experimentKey).toBe(KEY);

    // Gate 1: nothing is created without the exact typed flag key.
    const dossier = await call("GET", `/api/experiments/${KEY}/launch-dossier`);
    expect(dossier.status).toBe(200);
    expect(dossier.json.gate.expectedConfirmation).toBe(KEY);
    for (const bad of ["", "checkout", KEY.toUpperCase()]) {
      const r = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: bad });
      expect(r.status).toBe(400);
    }
    expect((await call("GET", `/api/experiments/${KEY}`)).json.state.lifecycle).toBe("locked");
    expect(runtime.mock?.state.features.length).toBe(0);

    const launched = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY });
    expect(launched.status).toBe(200);
    expect((await call("GET", `/api/experiments/${KEY}`)).json.state.lifecycle).toBe("launched");

    // Simulate, read out, and get a SHIP decision on labelled simulated data.
    const sim = await call("POST", `/api/experiments/${KEY}/simulate`, {
      users: 3000,
      effects: [{ variation: WINNER, event: "checkout_completed", relativeLift: 0.4 }],
    });
    expect(sim.status).toBe(200);
    const ro = await call("POST", `/api/experiments/${KEY}/readout`, { refresh: true });
    expect(ro.status).toBe(200);
    expect(ro.json.decision.kind).toBe("SHIP");
    expect(ro.json.decision.dataLabel).toBe("simulated");

    // Gate 2: contradiction needs a reason; wrong confirmation is refused; nothing closes.
    expect((await call("POST", `/api/experiments/${KEY}/close`, { chosenKey: "control", typedConfirmation: "control" })).status).toBe(409);
    expect((await call("POST", `/api/experiments/${KEY}/close`, { chosenKey: WINNER, typedConfirmation: "control" })).status).toBe(400);
    expect((await call("GET", `/api/experiments/${KEY}`)).json.state.lifecycle).toBe("launched");

    const closed = await call("POST", `/api/experiments/${KEY}/close`, { chosenKey: WINNER, typedConfirmation: WINNER });
    expect(closed.status).toBe(200);
    expect(closed.json.state.lifecycle).toBe("closed");
    expect(closed.json.cleanup.validation.gitApplyCheck.ok).toBe(true);
    expect(closed.json.cleanup.patch).toContain("checkout_cta_copy");

    // Saved patch is retrievable, and the audit chain verifies with human approvals recorded via the console channel.
    const saved = await call("GET", `/api/experiments/${KEY}/cleanup`);
    expect(saved.json.patch).toContain("diff --git");
    const audit = await call("GET", `/api/experiments/${KEY}/audit`);
    expect(audit.json.verification.ok).toBe(true);
    const granted = audit.json.events.filter((e: any) => e.type === "approval.granted" && e.data.channel === "console");
    expect(granted.length).toBeGreaterThanOrEqual(2);
    expect(granted.every((e: any) => e.data.approvedBy === "ada")).toBe(true);
    // No secret material in anything the console served.
    expect(JSON.stringify(audit.json)).not.toContain(runtime.config.orgApiKey ?? "no-key-configured");
  }, 120_000);
});
