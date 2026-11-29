import {
  AttachMetricRequestSchema,
  CompleteExperimentRequestSchema,
  CONTROL_VARIANT_KEY,
  CreateExperimentRequestSchema,
  CreateFeatureRequestSchema,
  CreateMetricRequestSchema,
  CreateWarehouseConnectionRequestSchema,
  ExperimentRolloutRequestSchema,
  MetricAggregationSchema,
  MetricDefinitionSchema,
  MetricDirectionSchema,
  MvOptionTypeSchema,
  PatchExperimentRequestSchema,
  VALID_STATUS_TRANSITIONS,
  type ExperimentStatus,
  type ExperimentRolloutRequest,
} from "@expilot/contracts";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { ApiError, detail, intParam, paginate, parseBody } from "./http.js";
import { computeAndStore, settlePending } from "./refresh.js";
import {
  attachmentJson,
  experimentDetailJson,
  experimentListJson,
  experimentWriteJson,
  featureJson,
  metricJson,
  optionJson,
  warehouseJson,
} from "./serializers.js";
import type { MockState } from "./store.js";
import type { ExperimentRow, FeatureRow, MockFlagsmithOptions, RolloutRow } from "./types.js";

export interface AdminContext {
  state: MockState;
  options: Required<Pick<MockFlagsmithOptions, "environmentKey" | "orgApiKey" | "projectId" | "cooldownSeconds" | "computeDelayMs" | "experimentationEnabled" | "mvOptionsListShape" | "validateEventTimestamps" | "reverseResultsMetrics">>;
}

const STATUSES = ["created", "running", "paused", "completed"] as const;

/**
 * Server-side metric create: DRF defaults aggregation to `mean` and direction to `up` when omitted
 * (contract section 4). The client-side request schema (contracts) is stricter than the server.
 */
const MetricCreateBody = z.strictObject({
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  aggregation: MetricAggregationSchema.default("mean"),
  direction: MetricDirectionSchema.default("up"),
  definition: MetricDefinitionSchema,
});

/**
 * Server-side MV option create: `default_percentage_allocation` defaults to 100 (contract fact 10) so a client that
 * forgets to send 0 fails on the second option exactly like the real API.
 */
const MvOptionCreateBody = z.strictObject({
  /** Required by the real serializer (live-verified): a body without it is 400 {"feature":["This field is required."]}. */
  feature: z.number().int(),
  type: MvOptionTypeSchema,
  string_value: z.string().optional(),
  integer_value: z.number().int().optional(),
  boolean_value: z.boolean().optional(),
  key: z.string().regex(/^[-a-zA-Z0-9_]+$/, "Enter a valid slug."),
  default_percentage_allocation: z.number().min(0).max(100).default(100),
});

function field(name: string, message: string): ApiError {
  return new ApiError(400, { [name]: [message] });
}

function validateRollout(feature: FeatureRow, rollout: ExperimentRolloutRequest): void {
  const seen = new Set<number>();
  let total = 0;
  for (const v of rollout.multivariate_feature_state_values) {
    if (!feature.options.some((o) => o.id === v.multivariate_feature_option)) {
      throw field("experiment_rollout", `Multivariate option ${v.multivariate_feature_option} does not belong to this feature.`);
    }
    if (seen.has(v.multivariate_feature_option)) throw field("experiment_rollout", "Duplicate multivariate option in rollout.");
    seen.add(v.multivariate_feature_option);
    total += v.percentage_allocation;
  }
  if (total > 100) throw field("experiment_rollout", "Variant percentage allocations must sum to at most 100.");
}

function toRolloutRow(body: ExperimentRolloutRequest): RolloutRow {
  return {
    enabled: body.enabled,
    rolloutPercentage: body.rollout_percentage,
    featureStateValue: body.feature_state_value,
    mvValues: body.multivariate_feature_state_values.map((v) => ({ ...v })),
    audience: body.audience ? { match: body.audience.match, segmentIds: body.audience.segment_ids } : null,
  };
}

function transition(state: MockState, experiment: ExperimentRow, to: ExperimentStatus): void {
  if (!VALID_STATUS_TRANSITIONS[experiment.status].includes(to)) {
    throw detail(400, "Unable to transition experiment status.");
  }
  experiment.status = to;
  experiment.updatedAt = state.nowIso();
}

export function createAdminRoutes(ctx: AdminContext): Hono {
  const { state, options } = ctx;
  const app = new Hono();

  // ---- auth + gate -------------------------------------------------------------------------------------------
  const adminAuth: MiddlewareHandler = async (c, next) => {
    const header = c.req.header("authorization");
    if (!header) throw detail(401, "Authentication credentials were not provided.");
    // UNVERIFIED in the contract: a bad admin key may be 401 or 403. The mock answers 401.
    if (!header.startsWith("Api-Key ") || header.slice("Api-Key ".length) !== options.orgApiKey) throw detail(401, "Invalid API Key.");
    await next();
  };
  // Scoped: a sub-app's "*" middleware would otherwise also guard the SDK routes mounted beside it.
  app.use("/api/v1/environments/*", adminAuth);
  app.use("/api/v1/projects/*", adminAuth);

  const gate = (envKey: string | undefined): void => {
    if (!options.experimentationEnabled || envKey !== options.environmentKey) {
      throw detail(403, "You do not have permission to perform this action.");
    }
  };
  const base = "/api/v1/environments/:env";
  app.use(`${base}/warehouse-connections/*`, async (c, next) => { gate(c.req.param("env")); await next(); });
  app.use(`${base}/experiment-metrics/*`, async (c, next) => { gate(c.req.param("env")); await next(); });
  app.use(`${base}/experiments/*`, async (c, next) => { gate(c.req.param("env")); await next(); });

  const requireProject = (raw: string | undefined): void => {
    if (intParam(raw) !== options.projectId) throw detail(404, "Not found.");
  };
  const requireExperiment = (raw: string | undefined): ExperimentRow => {
    const experiment = state.experiment(intParam(raw));
    if (!experiment) throw detail(404, "Not found.");
    return experiment;
  };

  // ---- discovery (response bodies UNVERIFIED: minimal) --------------------------------------------------------
  app.get("/api/v1/projects/", (c) =>
    c.json(paginate(c, [{ id: options.projectId, name: "ExPilot Mock Project", organisation: 1 }])),
  );
  app.get("/api/v1/environments/", (c) =>
    c.json(paginate(c, [{ id: 1, name: "Mock", api_key: options.environmentKey, project: options.projectId }])),
  );
  app.get(`${base}/`, (c) => {
    if (c.req.param("env") !== options.environmentKey) throw detail(404, "Not found.");
    return c.json({ id: 1, name: "Mock", api_key: options.environmentKey, project: options.projectId });
  });

  // ---- warehouse connections (contract 3) ---------------------------------------------------------------------
  app.get(`${base}/warehouse-connections/`, (c) => {
    const withStats = c.req.query("exclude_event_stats") !== "true";
    return c.json(state.warehouses.map((w) => warehouseJson(state, w, withStats)));
  });
  app.post(`${base}/warehouse-connections/`, async (c) => {
    const body = await parseBody(c, CreateWarehouseConnectionRequestSchema);
    if (state.warehouses.length > 0) throw detail(409, "This environment already has an active warehouse connection.");
    const row = {
      id: state.nextId("warehouse"),
      warehouseType: body.warehouse_type,
      status: "connected" as const,
      statusDetail: null,
      name: null,
      config: { ...body.config },
      createdAt: state.nowIso(),
    };
    state.warehouses.push(row);
    return c.json(warehouseJson(state, row, true), 201);
  });
  app.get(`${base}/warehouse-connections/:id/`, (c) => {
    const row = state.warehouses.find((w) => w.id === intParam(c.req.param("id")));
    if (!row) throw detail(404, "Not found.");
    return c.json(warehouseJson(state, row, true));
  });
  app.delete(`${base}/warehouse-connections/:id/`, (c) => {
    const id = intParam(c.req.param("id"));
    const index = state.warehouses.findIndex((w) => w.id === id);
    if (index < 0) throw detail(404, "Not found.");
    state.warehouses.splice(index, 1); // soft delete in Flagsmith: stored events remain, ingestion stops
    return c.body(null, 204);
  });

  // ---- features and MV options (contract 6) --------------------------------------------------------------------
  const projectBase = "/api/v1/projects/:pid/features";
  app.get(`${projectBase}/`, (c) => {
    requireProject(c.req.param("pid"));
    const search = (c.req.query("search") ?? "").toLowerCase();
    const items = state.features.filter((f) => f.name.toLowerCase().includes(search));
    const page = paginate(c, items);
    return c.json({ ...page, results: page.results.map(featureJson) });
  });
  app.post(`${projectBase}/`, async (c) => {
    requireProject(c.req.param("pid"));
    const body = await parseBody(c, CreateFeatureRequestSchema);
    // UNVERIFIED: exact duplicate-name error text was not read; the unique index makes it a 400.
    if (state.featureByName(body.name)) throw field("name", "Feature with that name already exists for this project.");
    const row: FeatureRow = {
      id: state.nextId("feature"),
      name: body.name,
      description: body.description ?? null,
      initialValue: body.initial_value,
      defaultEnabled: body.default_enabled,
      options: [],
      env: { enabled: body.default_enabled },
    };
    state.features.push(row);
    return c.json(featureJson(row), 201);
  });
  app.get(`${projectBase}/:fid/`, (c) => {
    requireProject(c.req.param("pid"));
    const feature = state.feature(intParam(c.req.param("fid")));
    if (!feature) throw detail(404, "Not found.");
    return c.json(featureJson(feature));
  });
  app.get(`${projectBase}/:fid/mv-options/`, (c) => {
    requireProject(c.req.param("pid"));
    const feature = state.feature(intParam(c.req.param("fid")));
    if (!feature) throw detail(404, "Not found.");
    const items = [...feature.options].sort((a, b) => a.id - b.id).map((o) => ({ ...optionJson(o), feature: feature.id }));
    if (options.mvOptionsListShape === "paginated") return c.json(paginate(c, items));
    return c.json(items);
  });
  app.post(`${projectBase}/:fid/mv-options/`, async (c) => {
    requireProject(c.req.param("pid"));
    const feature = state.feature(intParam(c.req.param("fid")));
    if (!feature) throw detail(404, "Not found.");
    const body = await parseBody(c, MvOptionCreateBody);
    if (body.feature !== feature.id) throw field("feature", `Invalid pk "${body.feature}" - object does not exist.`);
    if (body.key === CONTROL_VARIANT_KEY) throw field("key", '"control" is a reserved variant key.');
    if (feature.options.some((o) => o.key === body.key)) throw field("key", "Variant key must be unique per feature.");
    const valueField = { unicode: body.string_value, int: body.integer_value, bool: body.boolean_value }[body.type];
    if (valueField === undefined) {
      throw field({ unicode: "string_value", int: "integer_value", bool: "boolean_value" }[body.type], `This field is required for type "${body.type}".`);
    }
    const total = feature.options.reduce((acc, o) => acc + o.defaultPercentageAllocation, 0) + body.default_percentage_allocation;
    if (total > 100) throw new ApiError(400, { non_field_errors: ["Invalid percentage allocation"] });
    const id = state.nextId("option");
    const row = {
      id,
      uuid: `00000000-0000-4000-8000-${id.toString(16).padStart(12, "0")}`,
      type: body.type,
      stringValue: body.type === "unicode" ? (body.string_value ?? null) : null,
      integerValue: body.type === "int" ? (body.integer_value ?? null) : null,
      booleanValue: body.type === "bool" ? (body.boolean_value ?? null) : null,
      defaultPercentageAllocation: body.default_percentage_allocation,
      key: body.key,
      envAllocation: body.default_percentage_allocation,
    };
    feature.options.push(row); // the first option flips the feature to MULTIVARIATE
    return c.json({ ...optionJson(row), feature: feature.id }, 201);
  });

  // ---- metrics catalogue (contract 4) -------------------------------------------------------------------------
  app.get(`${base}/experiment-metrics/`, (c) => {
    const q = (c.req.query("q") ?? "").toLowerCase();
    const items = state.metrics.filter((m) => m.name.toLowerCase().includes(q));
    const page = paginate(c, items);
    return c.json({ ...page, results: page.results.map((m) => metricJson(state, m)) });
  });
  app.post(`${base}/experiment-metrics/`, async (c) => {
    const body = await parseBody(c, MetricCreateBody);
    const now = state.nowIso();
    const row = {
      id: state.nextId("metric"),
      name: body.name,
      description: body.description ?? null,
      aggregation: body.aggregation,
      direction: body.direction,
      event: body.definition.event,
      createdAt: now,
      updatedAt: now,
    };
    state.metrics.push(row); // duplicates allowed: Flagsmith's create is not idempotent
    return c.json(metricJson(state, row), 201);
  });
  app.get(`${base}/experiment-metrics/:id/`, (c) => {
    const metric = state.metric(intParam(c.req.param("id")));
    if (!metric) throw detail(404, "Not found.");
    return c.json(metricJson(state, metric));
  });
  app.delete(`${base}/experiment-metrics/:id/`, (c) => {
    const id = intParam(c.req.param("id"));
    const index = state.metrics.findIndex((m) => m.id === id);
    if (index < 0) throw detail(404, "Not found.");
    if (state.experiments.some((e) => e.status !== "completed" && e.attachments.some((a) => a.metricId === id))) {
      throw detail(409, "Cannot delete a metric attached to an active experiment. Detach it or complete the experiment first.");
    }
    state.metrics.splice(index, 1);
    return c.body(null, 204);
  });

  // ---- experiments (contract 5) -------------------------------------------------------------------------------
  const exp = `${base}/experiments`;

  app.get(`${exp}/`, (c) => {
    const q = (c.req.query("q") ?? "").toLowerCase();
    const wanted = c.req.queries("status") ?? [];
    for (const s of wanted) {
      if (!(STATUSES as readonly string[]).includes(s)) throw new ApiError(400, { status: [`"${s}" is not a valid choice.`] });
    }
    const matchesQ = (e: ExperimentRow): boolean =>
      q === "" || e.name.toLowerCase().includes(q) || (state.feature(e.featureId)?.name.toLowerCase().includes(q) ?? false);
    const searched = state.experiments.filter(matchesQ).sort((a, b) => b.id - a.id);
    const filtered = wanted.length > 0 ? searched.filter((e) => wanted.includes(e.status)) : searched;
    const page = paginate(c, filtered);
    const status_counts = Object.fromEntries(STATUSES.map((s) => [s, searched.filter((e) => e.status === s).length]));
    return c.json({ ...page, results: page.results.map((e) => experimentListJson(state, e)), status_counts });
  });

  app.post(`${exp}/`, async (c) => {
    const body = await parseBody(c, CreateExperimentRequestSchema);
    if (body.name.length > 255) throw field("name", "Ensure this field has no more than 255 characters.");
    const feature = state.feature(body.feature);
    if (!feature) throw field("feature", `Invalid pk "${body.feature}" - object does not exist.`);
    if (feature.options.length === 0) throw field("feature", "Experiments can only be created for multivariate flags.");
    const metricIds = new Set<number>();
    for (const m of body.metrics) {
      if (!state.metric(m.metric)) throw field("metrics", `Metric ${m.metric} does not exist in this environment.`);
      if (metricIds.has(m.metric)) throw field("metrics", `Metric ${m.metric} is attached more than once.`);
      metricIds.add(m.metric);
    }
    validateRollout(feature, body.experiment_rollout);
    if (state.activeExperimentFor(feature.id)) throw detail(409, "An active experiment already exists for this feature.");

    const now = state.nowIso();
    const row: ExperimentRow = {
      id: state.nextId("experiment"),
      featureId: feature.id,
      name: body.name,
      hypothesis: body.hypothesis ?? null,
      status: "created",
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      endedAt: null,
      rolloutDecision: null,
      rolloutVariant: null,
      rollout: toRolloutRow(body.experiment_rollout),
      // `metrics` order is preserved on insert (primary first).
      attachments: body.metrics.map((m) => ({ id: state.nextId("attachment"), metricId: m.metric, expectedDirection: m.expected_direction, createdAt: now })),
      results: null,
    };
    // Side effect (contract 5.1): first rollout resets every variant's allocation on the environment default to 0.
    for (const o of feature.options) o.envAllocation = 0;
    state.experiments.push(row);
    return c.json(experimentWriteJson(row), 201);
  });

  app.get(`${exp}/results/`, () => {
    // Legacy trait-based analytics endpoint; unrelated to experiments/{id}/results/. Not implemented on purpose.
    throw detail(404, "Legacy experiment analytics are not implemented by the mock.");
  });

  app.get(`${exp}/:id/`, (c) => c.json(experimentDetailJson(state, requireExperiment(c.req.param("id")))));

  app.patch(`${exp}/:id/`, async (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const body = await parseBody(c, PatchExperimentRequestSchema);
    if (body.name !== undefined) experiment.name = body.name;
    if (body.hypothesis !== undefined) experiment.hypothesis = body.hypothesis;
    experiment.updatedAt = state.nowIso();
    return c.json(experimentWriteJson(experiment));
  });

  app.delete(`${exp}/:id/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    if (experiment.status === "running") throw detail(400, "Cannot delete a running experiment. Pause or complete it first.");
    state.experiments.splice(state.experiments.indexOf(experiment), 1);
    return c.body(null, 204);
  });

  app.post(`${exp}/:id/start/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    transition(state, experiment, "running");
    experiment.startedAt ??= state.nowIso();
    experiment.rollout.enabled = true; // start/ flips a disabled rollout override on
    return c.json(experimentListJson(state, experiment));
  });

  app.post(`${exp}/:id/pause/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    if (experiment.status !== "running") throw detail(400, "Unable to transition experiment status.");
    transition(state, experiment, "paused");
    return c.json(experimentListJson(state, experiment));
  });

  app.post(`${exp}/:id/complete/`, async (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const body = await parseBody(c, CompleteExperimentRequestSchema);
    const feature = state.feature(experiment.featureId);
    if (!feature) throw detail(404, "Not found.");
    if (body.rollout_decision === "variant" && !feature.options.some((o) => o.id === body.rollout_variant)) {
      throw field("rollout_variant", "rollout_variant must be a multivariate option of this experiment's feature.");
    }
    transition(state, experiment, "completed");
    experiment.endedAt = state.nowIso();
    experiment.rolloutDecision = body.rollout_decision;
    experiment.rolloutVariant = body.rollout_variant ?? null;
    // complete/ IS the rollout: rewrite the environment default (contract 5.3); control/variant force enabled:true.
    feature.env.enabled = body.rollout_decision !== "disable";
    for (const o of feature.options) o.envAllocation = body.rollout_decision === "variant" && o.id === body.rollout_variant ? 100 : 0;
    return c.json(experimentListJson(state, experiment));
  });

  app.patch(`${exp}/:id/rollout/`, async (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const body = await parseBody(c, ExperimentRolloutRequestSchema);
    if (experiment.status === "completed") throw detail(400, "Cannot change the rollout of a completed experiment.");
    const feature = state.feature(experiment.featureId);
    if (feature) validateRollout(feature, body);
    experiment.rollout = toRolloutRow(body);
    experiment.updatedAt = state.nowIso();
    return c.json(experimentListJson(state, experiment));
  });

  // ---- results (contract 5.4) ---------------------------------------------------------------------------------
  app.get(`${exp}/:id/results/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    settlePending(ctx, experiment);
    const r = experiment.results;
    if (!r) return c.json({ results: null });
    return c.json({
      results: {
        as_of: r.asOf,
        last_error_at: r.lastErrorAt,
        refresh_requested_at: r.refreshRequestedAt,
        is_final: r.isFinal,
        payload: r.payload,
      },
    });
  });

  app.post(`${exp}/:id/results/refresh/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    settlePending(ctx, experiment);
    if (experiment.status === "created") throw detail(400, "Cannot refresh results before the experiment starts.");
    if (experiment.status === "completed" && experiment.results?.isFinal) throw detail(400, "Results are final for this completed experiment.");
    const now = state.nowMs();
    const last = experiment.results?.refreshRequestedAt ? Date.parse(experiment.results.refreshRequestedAt) : null;
    if (last !== null) {
      const remaining = options.cooldownSeconds - (now - last) / 1000;
      if (remaining > 0) {
        throw detail(429, "A refresh was requested recently. Try again later.", { "Retry-After": String(Math.ceil(remaining)) });
      }
    }
    const row = (experiment.results ??= { asOf: null, lastErrorAt: null, refreshRequestedAt: null, isFinal: false, payload: null, pendingReadyAtMs: null });
    row.refreshRequestedAt = state.nowIso();
    if (options.computeDelayMs <= 0) computeAndStore(ctx, experiment);
    else row.pendingReadyAtMs = now + options.computeDelayMs;
    return c.body(null, 202);
  });

  // ---- experiment-attached metrics (contract 5.5) -------------------------------------------------------------
  app.get(`${exp}/:id/metrics/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    return c.json(experiment.attachments.map((a) => attachmentJson(state, a)));
  });
  app.post(`${exp}/:id/metrics/`, async (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const body = await parseBody(c, AttachMetricRequestSchema);
    if (experiment.status === "completed") throw field("metric", "Cannot attach metrics to a completed experiment.");
    if (!state.metric(body.metric)) throw field("metric", `Metric ${body.metric} does not exist in this environment.`);
    if (experiment.attachments.some((a) => a.metricId === body.metric)) throw field("metric", "This metric is already attached to the experiment.");
    const row = { id: state.nextId("attachment"), metricId: body.metric, expectedDirection: body.expected_direction, createdAt: state.nowIso() };
    experiment.attachments.push(row);
    return c.json(attachmentJson(state, row), 201);
  });
  app.patch(`${exp}/:id/metrics/:mid/`, async (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const attachment = experiment.attachments.find((a) => a.id === intParam(c.req.param("mid")));
    if (!attachment) throw detail(404, "Not found.");
    const body = await parseBody(c, AttachMetricRequestSchema.pick({ expected_direction: true }));
    attachment.expectedDirection = body.expected_direction;
    return c.json(attachmentJson(state, attachment));
  });
  app.delete(`${exp}/:id/metrics/:mid/`, (c) => {
    const experiment = requireExperiment(c.req.param("id"));
    const index = experiment.attachments.findIndex((a) => a.id === intParam(c.req.param("mid")));
    if (index < 0) throw detail(404, "Not found.");
    if (experiment.status === "completed") throw detail(400, "Cannot detach metrics from a completed experiment.");
    experiment.attachments.splice(index, 1);
    return c.body(null, 204);
  });

  return app;
}
