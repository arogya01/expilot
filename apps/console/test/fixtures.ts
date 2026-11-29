import { vi } from "vitest";
import { createApprovalIssuer, createRandomNonceSource } from "@expilot/agent";
import {
  CooldownError,
  type Approval,
  type CloseDossier,
  type Decision,
  type ExpilotServices,
  type GateRequest,
  type LaunchDossier,
  type PreRegistration,
} from "@expilot/contracts";
import type { ConsoleRuntime } from "../src/server/app.js";

export const HASH = "a".repeat(64);
export const TOKEN = "test-token-0123456789";
export const LOGIN = "login-code-0123456789";
export const SECRET = "console-test-secret-0123456789";
export const KEY = "checkout_cta_copy";
export const WINNER = "complete_secure_checkout";

export const prereg = {
  body: {
    experimentKey: KEY,
    flagKey: KEY,
    variations: [{ key: WINNER, value: "Complete secure checkout", weight: 50 }],
  },
  lock: { algorithm: "sha256", originalSha256: HASH, currentSha256: HASH, lockedAt: "2026-11-27T00:00:00.000Z" },
  amendments: [],
} as unknown as PreRegistration;

export const launchGate: GateRequest = {
  gate: "gate1_launch",
  actions: ["feature.create", "experiment.start"],
  target: KEY,
  preregHash: HASH,
  expectedConfirmation: KEY,
  acceptedConfirmations: [KEY],
  summary: [],
};

export const simulateGate: GateRequest = {
  gate: "gate_simulate",
  actions: ["simulate.live"],
  target: KEY,
  preregHash: HASH,
  expectedConfirmation: KEY,
  acceptedConfirmations: [KEY],
  summary: [],
};

export function decision(kind: Decision["kind"] = "SHIP"): Decision {
  const allowed = kind === "SHIP" ? [WINNER] : kind === "KEEP_RUNNING" ? [] : ["control"];
  return {
    kind,
    rule: "PRIMARY_WIN",
    winner: kind === "SHIP" ? WINNER : null,
    allowedCloseKeys: allowed,
    recommendedRollout: null,
    reasons: ["test"],
    peekingWarning: false,
    likelyCauses: [],
    terminal: kind !== "KEEP_RUNNING",
    dataLabel: "simulated",
    evaluatedAt: "2026-11-27T00:00:00.000Z",
  };
}

export interface Harness {
  runtime: ConsoleRuntime;
  services: { [K in keyof ExpilotServices]: ReturnType<typeof vi.fn> };
  issue: ReturnType<typeof vi.fn>;
  state: { launchDossier: LaunchDossier; decisionKind: Decision["kind"]; simulateRequired: boolean };
}

export function makeHarness(): Harness {
  const real = createApprovalIssuer(SECRET, { now: () => new Date(), sleep: async () => undefined }, createRandomNonceSource());
  const issue = vi.fn(real.issue.bind(real));
  const state = {
    simulateRequired: false,
    decisionKind: "SHIP" as Decision["kind"],
    launchDossier: { prereg, preflight: { experimentKey: KEY, ranAt: "", checks: [], passed: true }, plannedSteps: [], gate: launchGate, summary: [] } as LaunchDossier,
  };
  const services = {
    list: vi.fn(async () => []),
    get: vi.fn(async () => ({ prereg, state: {}, latestReadout: null })),
    plan: vi.fn(async () => ({ prereg, scan: null, notes: [] })),
    amend: vi.fn(),
    prepareAmend: vi.fn(),
    prepareSimulate: vi.fn(async () => ({ required: state.simulateRequired, gate: state.simulateRequired ? simulateGate : null, summary: [] })),
    preflight: vi.fn(async () => state.launchDossier.preflight),
    prepareLaunch: vi.fn(async () => state.launchDossier),
    launch: vi.fn(async (_k: string, _a: Approval[]) => ({ state: {}, steps: [] })),
    simulate: vi.fn(async () => ({})),
    readout: vi.fn(async () => ({})),
    prepareClose: vi.fn(async (_k: string, chosen: string) => {
      const d = decision(state.decisionKind);
      const gate: GateRequest = {
        gate: "gate2_close",
        actions: ["experiment.complete"],
        target: KEY,
        preregHash: HASH,
        expectedConfirmation: d.allowedCloseKeys[0] ?? "control",
        acceptedConfirmations: ["control", WINNER],
        summary: [],
      };
      return { readout: {}, decision: d, chosenKey: chosen, requiresOverride: !d.allowedCloseKeys.includes(chosen), completePayload: { rollout_decision: "control" }, gate, summary: [] } as unknown as CloseDossier;
    }),
    close: vi.fn(async (_k: string, _c: string, _a: Approval[]) => ({ state: {}, cleanup: null, nextCommands: [] })),
    cleanup: vi.fn(async () => ({})),
    watch: vi.fn(),
    memo: vi.fn(async () => ({})),
    audit: vi.fn(async () => []),
    auditVerify: vi.fn(async () => ({ ok: true, count: 0 })),
  };
  const runtime: ConsoleRuntime = {
    services: services as unknown as ExpilotServices,
    human: { issuer: { issue } },
    config: { flagsmith: "mock", llm: "mock" },
  };
  return { runtime, services: services as unknown as Harness["services"], issue, state };
}

export { CooldownError };
