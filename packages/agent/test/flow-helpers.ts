import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCleanupGenerator } from "@expilot/cleanup";
import type { Approval, ExpilotConfig, ExpilotServices, TrafficSimulator, ApprovalIssuer, GateRequest } from "@expilot/contracts";
import { createManualClock, startMockFlagsmith, type ManualClock, type MockFlagsmithHandle } from "@expilot/mock-flagsmith";
import { createTrafficSimulator } from "@expilot/simulator";
import { createDecisionEngine, createStatsEngine } from "@expilot/stats";
import { createApprovalGuard, createApprovalIssuer } from "../src/approval/approval.js";
import { createFileAuditLog } from "../src/audit/fileAuditLog.js";
import { loadConfig } from "../src/config.js";
import { createApprovalSecret, createRandomNonceSource } from "../src/hash.js";
import { createMockLlm, DEMO_HYPOTHESIS } from "../src/llm/mock.js";
import { createServices } from "../src/services/services.js";
import { createFileExperimentStore } from "../src/store/fileStore.js";
import { tempDir } from "./helpers.js";

export const DEMO_REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../demo/checkout-app");
export const KEY = "checkout_cta_copy";
export const WINNER = "complete_secure_checkout";

export interface Flow {
  svc: ExpilotServices;
  issuer: ApprovalIssuer;
  mock: MockFlagsmithHandle;
  clock: ManualClock;
  dir: string;
  config: ExpilotConfig;
  audit: ReturnType<typeof createFileAuditLog>;
  store: ReturnType<typeof createFileExperimentStore>;
  /** Mint approvals for a gate the way the human-facing layer does, by typing `typed`. */
  approve(gate: GateRequest, typed?: string, overrideReason?: string): Approval[];
  close(): Promise<void>;
}

export interface FlowOptions {
  live?: boolean;
  eventsApiUrl?: (mock: MockFlagsmithHandle) => string;
  computeDelayMs?: number;
  simulator?: TrafficSimulator;
}

/** The runtime wiring with a virtual clock shared with the mock Flagsmith, so cooldowns and staleness are testable. */
export async function buildFlow(o: FlowOptions = {}): Promise<Flow> {
  const clock = createManualClock(new Date());
  const mock = await startMockFlagsmith({ cooldownSeconds: 300, clock, computeDelayMs: o.computeDelayMs ?? 0 });
  const dir = await tempDir("expilot-flow-");
  const base = loadConfig({ EXPILOT_FLAGSMITH: "mock", EXPILOT_LLM: "mock", EXPILOT_EXPERIMENTS_DIR: dir });
  const config: ExpilotConfig = {
    ...base,
    flagsmith: o.live ? "live" : "mock",
    apiUrl: mock.apiUrl,
    eventsApiUrl: o.eventsApiUrl ? o.eventsApiUrl(mock) : mock.eventsApiUrl,
    orgApiKey: mock.orgApiKey,
    environmentKey: mock.environmentKey,
    serverKey: mock.serverKey,
    projectId: mock.projectId,
  };
  const store = createFileExperimentStore(dir);
  const audit = createFileAuditLog(store, clock);
  const secret = createApprovalSecret();
  const issuer = createApprovalIssuer(secret, clock, createRandomNonceSource());
  const svc = createServices({
    config,
    store,
    audit,
    guard: createApprovalGuard(secret, audit),
    clock,
    llm: createMockLlm(),
    stats: createStatsEngine(),
    decisions: createDecisionEngine(),
    cleanup: createCleanupGenerator(),
    simulator: o.simulator ?? createTrafficSimulator(),
    cooldownSeconds: 300,
    pollIntervalSeconds: 0.1,
    pollTimeoutSeconds: 120,
  });
  return {
    svc,
    issuer,
    mock,
    clock,
    dir,
    config,
    audit,
    store,
    approve: (gate, typed = gate.expectedConfirmation, overrideReason) =>
      issuer.issue({ request: gate, typedConfirmation: typed, approvedBy: "ana", channel: "cli", ...(overrideReason ? { overrideReason } : {}) }),
    close: () => mock.close(),
  };
}

/** plan (with the demo repo) and launch through Gate 1. */
export async function planAndLaunch(f: Flow): Promise<string> {
  const plan = await f.svc.plan({ hypothesis: DEMO_HYPOTHESIS, repoPath: DEMO_REPO });
  const key = plan.prereg.body.experimentKey;
  const dossier = await f.svc.prepareLaunch(key);
  if (!dossier.gate) throw new Error("preflight should pass for the fixture");
  await f.svc.launch(key, f.approve(dossier.gate));
  return key;
}
