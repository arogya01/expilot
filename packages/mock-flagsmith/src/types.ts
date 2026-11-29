import type {
  Clock,
  ExpectedDirection,
  ExperimentStatus,
  FlagsmithResultsPayload,
  MetricAggregation,
  MetricDirection,
  MvOptionType,
  RolloutDecision,
  WarehouseStatus,
  WarehouseType,
  FeatureValue,
} from "@expilot/contracts";

export interface MockFlagsmithOptions {
  port?: number;
  host?: string;
  /** Shared with the caller so cooldown and event windows follow the same virtual time. Default: wall clock. */
  clock?: Clock;
  /** Default true: a connected `postgres` + `{source:"flagsmith_database"}` connection exists at start. */
  seedWarehouseConnection?: boolean;
  /** Results refresh cooldown in seconds. Default: the contract value (300). */
  cooldownSeconds?: number;
  /**
   * Simulated asynchronous computation: after a refresh request, `as_of` only advances once this many ms of
   * `clock` time have passed (settled lazily on the next GET results/ or refresh). Default 0 = compute at request time.
   */
  computeDelayMs?: number;
  /** false reproduces EXPERIMENTATION_ENABLED=false (403 on experimentation endpoints). Default true. */
  experimentationEnabled?: boolean;
  /** Shape of GET mv-options/ (UNVERIFIED in the contract). Default "array". */
  mvOptionsListShape?: "array" | "paginated";
  /** Validate event timestamps against the server clock (10 days back, 24 h forward, after 2020). Default true. */
  validateEventTimestamps?: boolean;
  /** Return payload.metrics in reverse attachment order (the contract guarantees no order). Default false. */
  reverseResultsMetrics?: boolean;
  /** Env keys and ids. Defaults are fixed strings so tests are deterministic. */
  environmentKey?: string;
  serverKey?: string;
  orgApiKey?: string;
  projectId?: number;
}

export interface OptionRow {
  id: number;
  uuid: string;
  type: MvOptionType;
  stringValue: string | null;
  integerValue: number | null;
  booleanValue: boolean | null;
  /** Always 0 when created by ExPilot; defaults to 100 on the real endpoint. */
  defaultPercentageAllocation: number;
  key: string;
  /** Allocation on the ENVIRONMENT DEFAULT feature state (percent). Reset to 0 when an experiment is created. */
  envAllocation: number;
}

export interface FeatureRow {
  id: number;
  name: string;
  description: string | null;
  initialValue: string;
  defaultEnabled: boolean;
  options: OptionRow[];
  /** Environment default feature state. */
  env: { enabled: boolean };
}

export interface MetricRow {
  id: number;
  name: string;
  description: string | null;
  aggregation: MetricAggregation;
  direction: MetricDirection;
  event: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentRow {
  id: number;
  metricId: number;
  expectedDirection: ExpectedDirection;
  createdAt: string;
}

export interface RolloutRow {
  enabled: boolean;
  rolloutPercentage: number;
  featureStateValue: FeatureValue;
  mvValues: Array<{ multivariate_feature_option: number; percentage_allocation: number }>;
  audience: { match: "any" | "all"; segmentIds: number[] } | null;
}

export interface ResultsRow {
  asOf: string | null;
  lastErrorAt: string | null;
  refreshRequestedAt: string | null;
  isFinal: boolean;
  payload: FlagsmithResultsPayload | null;
  /** Set while a delayed computation is in flight. */
  pendingReadyAtMs: number | null;
}

export interface ExperimentRow {
  id: number;
  featureId: number;
  name: string;
  hypothesis: string | null;
  status: ExperimentStatus;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  rolloutDecision: RolloutDecision | null;
  rolloutVariant: number | null;
  rollout: RolloutRow;
  attachments: AttachmentRow[];
  results: ResultsRow | null;
}

export interface WarehouseRow {
  id: number;
  warehouseType: WarehouseType;
  status: WarehouseStatus;
  statusDetail: string | null;
  name: string | null;
  config: Record<string, unknown>;
  createdAt: string;
}

export interface StoredEvent {
  seq: number;
  event: string;
  featureName: string | null;
  identifier: string | null;
  value: string | null;
  traits: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  /** Epoch ms as sent by the SDK. */
  timestamp: number;
  receivedAt: string;
}

export interface IdentityRow {
  identifier: string;
  traits: Record<string, unknown>;
}
