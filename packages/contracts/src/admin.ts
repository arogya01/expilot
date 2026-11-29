import type { Approval } from "./approval.js";
import type {
  AttachMetricRequest,
  CompleteExperimentRequest,
  CreateExperimentRequest,
  CreateFeatureRequest,
  CreateMetricRequest,
  CreateMvOptionRequest,
  CreateWarehouseConnectionRequest,
  ExperimentDetail,
  ExperimentMetricAttachment,
  ExperimentRolloutRequest,
  ExperimentStatus,
  ExperimentSummary,
  FlagsmithFeature,
  FlagsmithMetric,
  MultivariateOption,
  Paginated,
  PatchExperimentRequest,
  WarehouseConnection,
} from "./flagsmith.js";
import type { FlagsmithResults } from "./results.js";

/**
 * Typed Flagsmith Admin API (docs/flagsmith-contract.md). One method per endpoint ExPilot uses.
 *
 * RULES FOR IMPLEMENTERS (@expilot/flagsmith real client, @expilot/mock-flagsmith is the server it talks to):
 *  - Auth header `Authorization: Api-Key <org key>`; `{env}` is the CLIENT-side environment key.
 *  - EVERY mutating method has a REQUIRED `approval: Approval` as its LAST parameter and must call
 *    ApprovalGuard.consume(...) with the matching action/target/preregHash BEFORE sending anything.
 *    (There is intentionally no overload without it.)
 *  - Validate request bodies with the zod request schemas and responses with the (loose) response schemas;
 *    throw ContractError on a response that violates the contract, FlagsmithApiError on non-2xx.
 *  - Append a "flagsmith.call" audit event (FlagsmithCallRecord, keys redacted) for every call.
 *  - Nothing is idempotent in Flagsmith: the *find* methods exist so callers can list-then-create.
 *  - refreshResults is a POST but is non-destructive and rate-limited by Flagsmith, so it needs no approval.
 */
export interface FlagsmithAdmin {
  // ---- warehouse (contract 3) ----
  listWarehouseConnections(): Promise<WarehouseConnection[]>;
  createWarehouseConnection(body: CreateWarehouseConnectionRequest, approval: Approval): Promise<WarehouseConnection>;

  // ---- features and MV options (contract 6) ----
  /** GET projects/{pid}/features/?search=<name>; returns exact-name matches only. */
  findFeature(name: string): Promise<FlagsmithFeature | null>;
  createFeature(body: CreateFeatureRequest, approval: Approval): Promise<FlagsmithFeature>;
  listMvOptions(featureId: number): Promise<MultivariateOption[]>;
  createMvOption(featureId: number, body: CreateMvOptionRequest, approval: Approval): Promise<MultivariateOption>;

  // ---- metrics catalogue (contract 4) ----
  /** GET experiment-metrics/?q=<name>; returns exact-name matches only. */
  findMetricByName(name: string): Promise<FlagsmithMetric | null>;
  createMetric(body: CreateMetricRequest, approval: Approval): Promise<FlagsmithMetric>;

  // ---- experiments (contract 5) ----
  /** GET experiments/?q=<feature name>&status=...; null if none. `statuses` default: created, running, paused. */
  findExperiment(featureName: string, statuses?: ExperimentStatus[]): Promise<ExperimentSummary | null>;
  listExperiments(query?: { q?: string; statuses?: ExperimentStatus[]; page?: number; pageSize?: number }): Promise<Paginated<ExperimentSummary>>;
  getExperiment(experimentId: number): Promise<ExperimentDetail>;
  createExperiment(body: CreateExperimentRequest, approval: Approval): Promise<ExperimentSummary>;
  patchExperiment(experimentId: number, body: PatchExperimentRequest, approval: Approval): Promise<ExperimentSummary>;
  updateRollout(experimentId: number, body: ExperimentRolloutRequest, approval: Approval): Promise<ExperimentSummary>;
  listExperimentMetrics(experimentId: number): Promise<ExperimentMetricAttachment[]>;
  attachMetric(experimentId: number, body: AttachMetricRequest, approval: Approval): Promise<ExperimentMetricAttachment>;

  startExperiment(experimentId: number, approval: Approval): Promise<ExperimentSummary>;
  pauseExperiment(experimentId: number, approval: Approval): Promise<ExperimentSummary>;
  /** Gate 2. `rollout_variant` is the MV option integer id. */
  completeExperiment(experimentId: number, body: CompleteExperimentRequest, approval: Approval): Promise<ExperimentSummary>;

  // ---- results (contract 5.4) ----
  /**
   * POST results/refresh/. 202 with empty body. Throws CooldownError(retryAfterSeconds) on 429 (Retry-After header,
   * falling back to 300). Throws FlagsmithApiError(400) before start or when results are already final.
   * Resolves with the request time (the client's Clock) so callers can track the cooldown and poll.
   */
  refreshResults(experimentId: number): Promise<{ requestedAt: string }>;
  /** GET results/ -> `{results: null | ResultsObject}`. */
  getResults(experimentId: number): Promise<FlagsmithResults>;
}

/** Connection settings. Secrets come from env vars at runtime and are never logged. */
export interface FlagsmithAdminConfig {
  /** e.g. http://localhost:8000/api/v1/ (trailing slash normalised). */
  apiUrl: string;
  orgApiKey: string;
  /** CLIENT-side environment key (the `{env}` path segment). */
  environmentKey: string;
  projectId: number;
}
