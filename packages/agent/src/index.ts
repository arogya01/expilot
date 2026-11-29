export { loadConfig } from "./config.js";
export { sha256Hex, hashCanonical, hmacSha256Hex, createRandomNonceSource, createApprovalSecret } from "./hash.js";

export { createFileAuditLog, computeAuditHash, type AuditPathResolver } from "./audit/fileAuditLog.js";
export { redact, scrubSecrets, REDACTED, type RedactOptions } from "./audit/redact.js";

export {
  createApprovalIssuer,
  createApprovalGuard,
  signApproval,
  DEFAULT_APPROVAL_TTL_SECONDS,
  type ApprovalGuardHandle,
  type ApprovalIssuerOptions,
} from "./approval/approval.js";

export { createMockLlm, DEMO_HYPOTHESIS, MOCK_MODEL } from "./llm/mock.js";
export { createAnthropicLlm, toAnthropicMessages, DEFAULT_ANTHROPIC_MODEL, type AnthropicLike, type AnthropicLlmOptions } from "./llm/anthropic.js";
export { assertSafeTools, completeWithTools, createRepoToolHost, type ToolHost, type ToolLoopOptions } from "./llm/tools.js";

export { scanRepo } from "./repo/scan.js";
export { grepRepo, type GrepMatch, type GrepResult } from "./repo/grep.js";
export { parseVersion, compareVersions, lowestVersionOfRange, meetsMinimum } from "./repo/semver.js";

export { createPreregDrafter, assembleBody, DEMO_SMALL_PRESET, lockPrereg, verifyPreregLock, MAX_SAMPLE_MULTIPLIER, type DraftInput, type DrafterOptions } from "./prereg/drafter.js";
export { LlmDraftSchema, LLM_DRAFT_JSON_SCHEMA, type LlmDraft } from "./prereg/llmDraft.js";

export { createGroundingValidator, groundNumbers, extractNumbers, type GroundingPayload } from "./memo/grounding.js";
export { createMemoNarrator, decisionContradiction, type MemoFallbackReason, type NarratorOptions } from "./memo/narrator.js";
export { templateMemo, pct } from "./memo/template.js";

export {
  watchStep,
  initialWatchState,
  WATCH_MIN_INTERVAL_SECONDS,
  type WatchAction,
  type WatchConfig,
  type WatchInput,
  type WatchState,
  type WatchStep,
} from "./watch/step.js";
export { runWatchLoop, type WatchLoopDeps } from "./watch/loop.js";

export { createFileExperimentStore } from "./store/fileStore.js";
export { runPreflight, type PreflightInput } from "./preflight/preflight.js";
export { createServices, SIM_GUARDRAIL_BASELINE_RATE, type ServiceDeps } from "./services/services.js";
export { applyAmendment, diffBodies } from "./services/amend.js";
export { createApprovalPool } from "./services/approvalPool.js";
export { createRuntime, systemClock, type Runtime, type RuntimeDeps } from "./runtime.js";

// Re-exported so the apps (which import only @expilot/agent and @expilot/contracts) can reach them.
export { startMockFlagsmith, type MockFlagsmithHandle } from "@expilot/mock-flagsmith";
export { parseEffectSpec } from "@expilot/simulator";
