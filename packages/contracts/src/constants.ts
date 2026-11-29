/**
 * Constants shared by every package. Values are taken from docs/flagsmith-contract.md
 * (Flagsmith v2.295.2, @flagsmith/nodejs 9.5.0, @flagsmith/flagsmith 12.6.0).
 */

/** Results refresh cooldown enforced by Flagsmith (429 + Retry-After inside this window). */
export const RESULTS_REFRESH_COOLDOWN_SECONDS = 300;
/** Flagsmith hides inference below this many identities per arm (control included, all aggregations). */
export const MIN_IDENTITIES_PER_ARM_FOR_INFERENCE = 50;
/** Flagsmith hides inference below this many conversions per arm (occurrence metrics only). */
export const MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE = 5;
/** SRM is only meaningful from this many total identities. */
export const SRM_MIN_TOTAL_IDENTITIES = 100;
/** Default SRM significance threshold: p below this means INVALID. */
export const DEFAULT_SRM_ALPHA = 0.001;
/** Default P(variant beats control) needed to ship. */
export const DEFAULT_WIN_THRESHOLD = 0.95;
/** Default P(harm beyond tolerance) at which a guardrail forces ROLL_BACK. */
export const DEFAULT_GUARDRAIL_HARM_THRESHOLD = 0.95;
/** Maximum number of guardrail metrics in a pre-registration. */
export const MAX_GUARDRAILS = 3;

/** The reserved variant key Flagsmith uses for the control arm. */
export const CONTROL_VARIANT_KEY = "control";
/** The exposure event name written by the SDKs. */
export const EXPOSURE_EVENT_NAME = "$flag_exposure";
/** Trait set on every simulated identity. */
export const SIMULATED_TRAIT_KEY = "simulated";

/** Poll protocol for results after refresh/ (mirrors the Flagsmith dashboard). */
export const RESULTS_POLL_INTERVAL_SECONDS = 10;
export const RESULTS_POLL_TIMEOUT_SECONDS = 120;

/** Minimum SDK versions for experimentation (docs-stated floors, see contract). */
export const MIN_SDK_VERSIONS = {
  "@flagsmith/flagsmith": "12.4.0",
  "@flagsmith/nodejs": "9.1.0",
  flagsmith: "6.3.0",
} as const;

/** Hash-chain genesis value for the first audit event of an experiment. */
export const AUDIT_GENESIS_HASH = "0".repeat(64);

/** Environment variable names. Real secrets only ever come from here at runtime. */
export const ENV_VARS = {
  mode: "EXPILOT_FLAGSMITH", // "mock" | "live"
  llm: "EXPILOT_LLM", // "mock" | "anthropic"
  apiUrl: "FLAGSMITH_API_URL", // e.g. http://localhost:8000/api/v1/
  eventsUrl: "FLAGSMITH_EVENTS_URL", // e.g. http://localhost:8000/api/
  orgApiKey: "FLAGSMITH_ORG_API_KEY",
  environmentKey: "FLAGSMITH_ENVIRONMENT_KEY",
  serverKey: "FLAGSMITH_SERVER_KEY",
  projectId: "FLAGSMITH_PROJECT_ID",
  anthropicKey: "ANTHROPIC_API_KEY",
  anthropicModel: "EXPILOT_ANTHROPIC_MODEL",
  experimentsDir: "EXPILOT_EXPERIMENTS_DIR",
} as const;

/** Prereg value type (rollout/complete vocabulary) -> MV option type (mv-options vocabulary). */
export const VALUE_TYPE_TO_MV_OPTION_TYPE = {
  string: "unicode",
  integer: "int",
  boolean: "bool",
} as const;

/** MV option type -> the field that carries its value on the mv-options endpoint. */
export const MV_OPTION_VALUE_FIELD = {
  unicode: "string_value",
  int: "integer_value",
  bool: "boolean_value",
} as const;
