import {
  ExpilotError,
  RESULTS_POLL_INTERVAL_SECONDS,
  RESULTS_POLL_TIMEOUT_SECONDS,
  RESULTS_REFRESH_COOLDOWN_SECONDS,
  type ApprovalIssuer,
  type AuditLog,
  type Clock,
  type ExperimentStore,
  type ExpilotConfig,
  type ExpilotServices,
  type LlmProvider,
  type NonceSource,
} from "@expilot/contracts";
import { createCleanupGenerator } from "@expilot/cleanup";
import { eventsBaseUrl } from "@expilot/flagsmith";
import { startMockFlagsmith, type MockFlagsmithHandle } from "@expilot/mock-flagsmith";
import { createTrafficSimulator } from "@expilot/simulator";
import { createDecisionEngine, createStatsEngine } from "@expilot/stats";
import { createApprovalGuard, createApprovalIssuer } from "./approval/approval.js";
import { createFileAuditLog } from "./audit/fileAuditLog.js";
import { loadAuditKey } from "./audit/key.js";
import { createApprovalSecret, createRandomNonceSource } from "./hash.js";
import { createAnthropicLlm } from "./llm/anthropic.js";
import { createMockLlm } from "./llm/mock.js";
import { createServices } from "./services/services.js";
import { createFileExperimentStore } from "./store/fileStore.js";

export interface RuntimeDeps {
  clock?: Clock;
  nonces?: NonceSource;
  llm?: LlmProvider;
  /** Local (and, in mock mode, mock-server) results refresh cooldown. Default 300 s (Flagsmith's own). */
  cooldownSeconds?: number;
  /** Seconds between GET results/ polls after a refresh. Default 10. */
  pollIntervalSeconds?: number;
  pollTimeoutSeconds?: number;
  fetch?: typeof fetch;
}

export interface Runtime {
  services: ExpilotServices;
  /** Human-facing layer ONLY (apps/cli after a prompt, apps/console after a typed POST). */
  human: { issuer: ApprovalIssuer };
  audit: AuditLog;
  store: ExperimentStore;
  /** Effective config (in mock mode filled with the mock server's URLs and keys). */
  config: ExpilotConfig;
  /** The in-process mock Flagsmith when config.flagsmith is "mock" (tests assert against its state); otherwise null. */
  mock: MockFlagsmithHandle | null;
  close(): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

function defaultEventsUrl(apiUrl: string): string {
  const host = new URL(apiUrl).hostname;
  return /(^|\.)flagsmith\.com$/.test(host) ? "https://events.api.flagsmith.com/" : eventsBaseUrl(apiUrl);
}

/**
 * Wires every library behind ExpilotServices. In mock mode it starts the in-process mock Flagsmith and fills the
 * URLs/keys. The approval issuer and guard share one per-process secret; the issuer is exposed only on `human`.
 */
export async function createRuntime(input: ExpilotConfig, deps: RuntimeDeps = {}): Promise<Runtime> {
  const clock = deps.clock ?? systemClock;
  const cooldownSeconds = deps.cooldownSeconds ?? RESULTS_REFRESH_COOLDOWN_SECONDS;
  let config = input;
  let mock: MockFlagsmithHandle | null = null;

  if (input.flagsmith === "mock") {
    mock = await startMockFlagsmith({ cooldownSeconds, ...(deps.clock ? { clock: deps.clock } : {}) });
    config = {
      ...input,
      apiUrl: mock.apiUrl,
      eventsApiUrl: mock.eventsApiUrl,
      orgApiKey: mock.orgApiKey,
      environmentKey: mock.environmentKey,
      serverKey: mock.serverKey,
      projectId: mock.projectId,
    };
  } else {
    const missing = [
      config.apiUrl ? null : "FLAGSMITH_API_URL",
      config.orgApiKey ? null : "FLAGSMITH_ORG_API_KEY",
      config.environmentKey ? null : "FLAGSMITH_ENVIRONMENT_KEY",
      config.projectId !== null ? null : "FLAGSMITH_PROJECT_ID",
    ].filter((v): v is string => v !== null);
    if (missing.length > 0) throw new ExpilotError(`EXPILOT_FLAGSMITH=live needs: ${missing.join(", ")}`);
    if (config.eventsApiUrl === null && config.apiUrl !== null) config = { ...config, eventsApiUrl: defaultEventsUrl(config.apiUrl) };
  }

  try {
    const store = createFileExperimentStore(config.experimentsDir);
    const audit = createFileAuditLog(store, clock, { headKey: loadAuditKey(config.experimentsDir) });
    const secret = createApprovalSecret();
    const nonces = deps.nonces ?? createRandomNonceSource();
    const guard = createApprovalGuard(secret, audit);
    const issuer = createApprovalIssuer(secret, clock, nonces);
    const llm = deps.llm ?? (config.llm === "mock" ? createMockLlm() : createAnthropicLlm(config));

    const services = createServices({
      config,
      store,
      audit,
      guard,
      clock,
      llm,
      stats: createStatsEngine(),
      decisions: createDecisionEngine(),
      cleanup: createCleanupGenerator(),
      simulator: createTrafficSimulator(),
      cooldownSeconds,
      pollIntervalSeconds: deps.pollIntervalSeconds ?? RESULTS_POLL_INTERVAL_SECONDS,
      pollTimeoutSeconds: deps.pollTimeoutSeconds ?? RESULTS_POLL_TIMEOUT_SECONDS,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    return {
      services,
      human: { issuer },
      audit,
      store,
      config,
      mock,
      close: async () => {
        await mock?.close();
      },
    };
  } catch (e) {
    await mock?.close();
    throw e;
  }
}
