import {
  AttachMetricRequestSchema,
  CompleteExperimentRequestSchema,
  ContractError,
  CreateExperimentRequestSchema,
  CreateFeatureRequestSchema,
  CreateMetricRequestSchema,
  CreateMvOptionRequestSchema,
  CreateWarehouseConnectionRequestSchema,
  ExperimentDetailSchema,
  ExperimentMetricAttachmentSchema,
  ExperimentRolloutRequestSchema,
  ExperimentSummarySchema,
  FlagsmithFeatureSchema,
  FlagsmithMetricSchema,
  FlagsmithResultsSchema,
  MultivariateOptionSchema,
  PatchExperimentRequestSchema,
  WarehouseConnectionSchema,
  nowIso,
  paginated,
  type Approval,
  type ApprovalAction,
  type ApprovalGuard,
  type AuditSink,
  type Clock,
  type ExperimentStatus,
  type ExperimentSummary,
  type FlagsmithAdmin,
  type FlagsmithAdminConfig,
  type Paginated,
} from "@expilot/contracts";
import type { ZodType } from "zod";
import { createHttpClient, parseWith, type HttpRequest } from "./http.js";

export interface FlagsmithAdminDeps {
  /** Audit key and the expected approval `target`. */
  experimentKey: string;
  /** Expected `Approval.preregHash` (lock.currentSha256), read at call time so amendments are honoured. */
  preregHash: () => string;
  guard: ApprovalGuard;
  audit: AuditSink;
  clock: Clock;
  fetch?: typeof fetch;
}

const DEFAULT_FIND_STATUSES: ExperimentStatus[] = ["created", "running", "paused"];
/** Safety bound when following `next` links. */
const MAX_PAGES = 50;

/**
 * Fetch-based Flagsmith Admin client (docs/flagsmith-contract.md). One instance per experiment.
 * Mutating methods: validate the body, consume the Approval (throws ApprovalError, nothing is sent), then call.
 */
export function createFlagsmithAdmin(config: FlagsmithAdminConfig, deps: FlagsmithAdminDeps): FlagsmithAdmin {
  const http = createHttpClient(config, deps);
  const E = "environments/{env}";
  const P = `projects/${config.projectId}`;

  async function read<T>(schema: ZodType<T>, req: HttpRequest): Promise<T> {
    const body = await http.json(req);
    return parseWith(schema, body, `${req.method} ${req.path}`, "response");
  }

  async function mutate<T>(action: ApprovalAction, approval: Approval, schema: ZodType<T> | null, req: HttpRequest): Promise<T> {
    deps.guard.consume(approval, { action, target: deps.experimentKey, preregHash: deps.preregHash() }, deps.clock);
    const body = await http.json({ ...req, approvalNonce: approval.nonce });
    if (schema === null) return undefined as T;
    return parseWith(schema, body, `${req.method} ${req.path}`, "response");
  }

  /** A list endpoint that is either a bare array or a paginated envelope. Follows `next` via `page`. */
  async function readAll<T>(item: ZodType<T>, path: string, query: HttpRequest["query"] = {}): Promise<T[]> {
    const out: T[] = [];
    const envelope = paginated(item);
    for (let page = 1; page <= MAX_PAGES; page++) {
      const req: HttpRequest = { method: "GET", path, query: page === 1 ? query : { ...query, page } };
      const body = await http.json(req);
      const endpoint = `GET ${path}`;
      if (Array.isArray(body)) {
        for (const el of body) out.push(parseWith(item, el, endpoint, "response"));
        return out;
      }
      const parsed = parseWith(envelope, body, endpoint, "response");
      out.push(...(parsed.results as T[]));
      if (!parsed.next) return out;
    }
    throw new ContractError(`GET ${path} exceeded ${MAX_PAGES} pages`, { endpoint: `GET ${path}` });
  }

  const encodeId = (id: number): number => {
    if (!Number.isInteger(id)) throw new ContractError(`id must be an integer, got ${String(id)}`);
    return id;
  };

  const admin: FlagsmithAdmin = {
    // ---- warehouse ----
    listWarehouseConnections: () => readAll(WarehouseConnectionSchema, `${E}/warehouse-connections/`),

    createWarehouseConnection(body, approval) {
      const b = parseWith(CreateWarehouseConnectionRequestSchema, body, "POST warehouse-connections", "request");
      return mutate("warehouse.create", approval, WarehouseConnectionSchema, { method: "POST", path: `${E}/warehouse-connections/`, body: b });
    },

    // ---- features and MV options ----
    async findFeature(name) {
      const all = await readAll(FlagsmithFeatureSchema, `${P}/features/`, { search: name });
      return all.find((f) => f.name === name) ?? null;
    },

    createFeature(body, approval) {
      const b = parseWith(CreateFeatureRequestSchema, body, "POST features", "request");
      return mutate("feature.create", approval, FlagsmithFeatureSchema, { method: "POST", path: `${P}/features/`, body: b });
    },

    listMvOptions: (featureId) => readAll(MultivariateOptionSchema, `${P}/features/${encodeId(featureId)}/mv-options/`),

    createMvOption(featureId, body, approval) {
      const b = parseWith(CreateMvOptionRequestSchema, body, "POST mv-options", "request");
      if (b.feature !== featureId) {
        throw new ContractError(`POST mv-options: body.feature (${b.feature}) must equal the feature id in the URL (${featureId})`);
      }
      return mutate("mv_option.create", approval, MultivariateOptionSchema, {
        method: "POST",
        path: `${P}/features/${encodeId(featureId)}/mv-options/`,
        body: b,
      });
    },

    // ---- metrics catalogue ----
    async findMetricByName(name) {
      const all = await readAll(FlagsmithMetricSchema, `${E}/experiment-metrics/`, { q: name, page_size: 999 });
      return all.find((m) => m.name === name) ?? null;
    },

    createMetric(body, approval) {
      const b = parseWith(CreateMetricRequestSchema, body, "POST experiment-metrics", "request");
      return mutate("metric.create", approval, FlagsmithMetricSchema, { method: "POST", path: `${E}/experiment-metrics/`, body: b });
    },

    // ---- experiments ----
    async findExperiment(featureName, statuses = DEFAULT_FIND_STATUSES) {
      const candidates = await readAll(ExperimentSummarySchema, `${E}/experiments/`, {
        q: featureName,
        status: statuses,
        page_size: 999,
      });
      let featureId: number | null | undefined;
      for (const exp of candidates) {
        if (!statuses.includes(exp.status)) continue;
        if (typeof exp.feature === "object") {
          if (exp.feature.name === featureName) return exp;
          continue;
        }
        // `feature` came back as a bare id: resolve the feature by name once and compare ids.
        if (featureId === undefined) featureId = (await admin.findFeature(featureName))?.id ?? null;
        if (featureId !== null && exp.feature === featureId) return exp;
      }
      return null;
    },

    listExperiments(query = {}) {
      return read(paginated(ExperimentSummarySchema), {
        method: "GET",
        path: `${E}/experiments/`,
        query: { q: query.q, status: query.statuses, page: query.page, page_size: query.pageSize },
      }) as Promise<Paginated<ExperimentSummary>>;
    },

    getExperiment: (id) => read(ExperimentDetailSchema, { method: "GET", path: `${E}/experiments/${encodeId(id)}/` }),

    createExperiment(body, approval) {
      const b = parseWith(CreateExperimentRequestSchema, body, "POST experiments", "request");
      return mutate("experiment.create", approval, ExperimentSummarySchema, { method: "POST", path: `${E}/experiments/`, body: b });
    },

    patchExperiment(id, body, approval) {
      const b = parseWith(PatchExperimentRequestSchema, body, "PATCH experiments/{id}", "request");
      return mutate("experiment.patch", approval, ExperimentSummarySchema, { method: "PATCH", path: `${E}/experiments/${encodeId(id)}/`, body: b });
    },

    updateRollout(id, body, approval) {
      const b = parseWith(ExperimentRolloutRequestSchema, body, "PATCH experiments/{id}/rollout", "request");
      return mutate("experiment.rollout", approval, ExperimentSummarySchema, {
        method: "PATCH",
        path: `${E}/experiments/${encodeId(id)}/rollout/`,
        body: b,
      });
    },

    listExperimentMetrics: (id) => readAll(ExperimentMetricAttachmentSchema, `${E}/experiments/${encodeId(id)}/metrics/`),

    attachMetric(id, body, approval) {
      const b = parseWith(AttachMetricRequestSchema, body, "POST experiments/{id}/metrics", "request");
      return mutate("experiment.attach_metric", approval, ExperimentMetricAttachmentSchema, {
        method: "POST",
        path: `${E}/experiments/${encodeId(id)}/metrics/`,
        body: b,
      });
    },

    startExperiment: (id, approval) =>
      mutate("experiment.start", approval, ExperimentSummarySchema, { method: "POST", path: `${E}/experiments/${encodeId(id)}/start/` }),

    pauseExperiment: (id, approval) =>
      mutate("experiment.pause", approval, ExperimentSummarySchema, { method: "POST", path: `${E}/experiments/${encodeId(id)}/pause/` }),

    completeExperiment(id, body, approval) {
      const b = parseWith(CompleteExperimentRequestSchema, body, "POST experiments/{id}/complete", "request");
      return mutate("experiment.complete", approval, ExperimentSummarySchema, {
        method: "POST",
        path: `${E}/experiments/${encodeId(id)}/complete/`,
        body: b,
      });
    },

    // ---- results ----
    async refreshResults(id) {
      const requestedAt = nowIso(deps.clock);
      // 202 with an empty body. Not approval-gated: non-destructive and rate limited by Flagsmith (429 -> CooldownError).
      await http.json({ method: "POST", path: `${E}/experiments/${encodeId(id)}/results/refresh/` });
      return { requestedAt };
    },

    getResults: (id) => read(FlagsmithResultsSchema, { method: "GET", path: `${E}/experiments/${encodeId(id)}/results/` }),
  };

  return asyncMethods(admin);
}

/** Every method must REJECT (never throw synchronously) on invalid input or a rejected approval. */
function asyncMethods<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(obj)) {
    out[name] = typeof fn === "function" ? async (...args: unknown[]) => (fn as (...a: unknown[]) => unknown)(...args) : fn;
  }
  return out as T;
}
