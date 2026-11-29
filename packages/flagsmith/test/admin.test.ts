import { describe, expect, it } from "vitest";
import {
  ApprovalError,
  ContractError,
  CooldownError,
  FlagsmithApiError,
  type Approval,
  type ApprovalAction,
  type FlagsmithAdmin,
} from "@expilot/contracts";
import { createFlagsmithAdmin, parseRetryAfter } from "../src/index.js";
import {
  API_URL,
  ENV_KEY,
  HASH,
  ORG_KEY,
  TARGET,
  approval,
  emptyResponse,
  jsonResponse,
  makeAudit,
  makeClock,
  makeGuard,
  stubFetch,
  type StubHandler,
} from "./helpers.js";

function setup(handler: StubHandler, opts: { hash?: () => string } = {}) {
  const stub = stubFetch(handler);
  const clock = makeClock();
  const audit = makeAudit();
  const guard = makeGuard();
  const admin = createFlagsmithAdmin(
    { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
    { experimentKey: TARGET, preregHash: opts.hash ?? (() => HASH), guard, audit, clock, fetch: stub.fetch },
  );
  return { admin, ...stub, clock, audit, guard };
}

const summary = { id: 3, feature: 11, name: "checkout_cta_copy", status: "running" };
const feature = { id: 11, name: "checkout_cta_copy" };
const mv = { id: 21, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 };
const metric = { id: 31, name: "Checkout completed", aggregation: "occurrence", direction: "up", definition: { version: 1, event: "checkout_completed" } };
const attachment = { id: 41, metric: 31, aggregation: "occurrence", direction: "up", expected_direction: "increase" };
const rollout = {
  enabled: false,
  rollout_percentage: 100,
  feature_state_value: { type: "string" as const, value: "Checkout" },
  multivariate_feature_state_values: [{ multivariate_feature_option: 21, percentage_allocation: 50 }],
};

interface MutCase {
  name: string;
  action: ApprovalAction;
  method: "POST" | "PATCH";
  path: string;
  status: number;
  response: unknown;
  body?: unknown;
  call: (a: FlagsmithAdmin, ap: Approval) => Promise<unknown>;
}

const mutating: MutCase[] = [
  {
    name: "createWarehouseConnection",
    action: "warehouse.create",
    method: "POST",
    path: `environments/${ENV_KEY}/warehouse-connections/`,
    status: 201,
    response: { id: 1, warehouse_type: "postgres", status: "connected" },
    body: { warehouse_type: "postgres", config: { source: "flagsmith_database" } },
    call: (a, ap) => a.createWarehouseConnection({ warehouse_type: "postgres", config: { source: "flagsmith_database" } }, ap),
  },
  {
    name: "createFeature",
    action: "feature.create",
    method: "POST",
    path: "projects/7/features/",
    status: 201,
    response: feature,
    body: { name: "checkout_cta_copy", initial_value: "Checkout", default_enabled: true },
    call: (a, ap) => a.createFeature({ name: "checkout_cta_copy", initial_value: "Checkout", default_enabled: true }, ap),
  },
  {
    name: "createMvOption",
    action: "mv_option.create",
    method: "POST",
    path: "projects/7/features/11/mv-options/",
    status: 201,
    response: mv,
    body: { feature: 11, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 },
    call: (a, ap) => a.createMvOption(11, { feature: 11, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 }, ap),
  },
  {
    name: "createMetric",
    action: "metric.create",
    method: "POST",
    path: `environments/${ENV_KEY}/experiment-metrics/`,
    status: 201,
    response: metric,
    body: { name: "Checkout completed", aggregation: "occurrence", direction: "up", definition: { version: 1, event: "checkout_completed" } },
    call: (a, ap) =>
      a.createMetric({ name: "Checkout completed", aggregation: "occurrence", direction: "up", definition: { version: 1, event: "checkout_completed" } }, ap),
  },
  {
    name: "createExperiment",
    action: "experiment.create",
    method: "POST",
    path: `environments/${ENV_KEY}/experiments/`,
    status: 201,
    response: { ...summary, status: "created" },
    body: { feature: 11, name: "checkout_cta_copy", metrics: [{ metric: 31, expected_direction: "increase" }], experiment_rollout: rollout },
    call: (a, ap) =>
      a.createExperiment({ feature: 11, name: "checkout_cta_copy", metrics: [{ metric: 31, expected_direction: "increase" }], experiment_rollout: rollout }, ap),
  },
  {
    name: "patchExperiment",
    action: "experiment.patch",
    method: "PATCH",
    path: `environments/${ENV_KEY}/experiments/3/`,
    status: 200,
    response: summary,
    body: { hypothesis: "h" },
    call: (a, ap) => a.patchExperiment(3, { hypothesis: "h" }, ap),
  },
  {
    name: "updateRollout",
    action: "experiment.rollout",
    method: "PATCH",
    path: `environments/${ENV_KEY}/experiments/3/rollout/`,
    status: 200,
    response: summary,
    body: rollout,
    call: (a, ap) => a.updateRollout(3, rollout, ap),
  },
  {
    name: "attachMetric",
    action: "experiment.attach_metric",
    method: "POST",
    path: `environments/${ENV_KEY}/experiments/3/metrics/`,
    status: 201,
    response: attachment,
    body: { metric: 31, expected_direction: "increase" },
    call: (a, ap) => a.attachMetric(3, { metric: 31, expected_direction: "increase" }, ap),
  },
  {
    name: "startExperiment",
    action: "experiment.start",
    method: "POST",
    path: `environments/${ENV_KEY}/experiments/3/start/`,
    status: 200,
    response: summary,
    call: (a, ap) => a.startExperiment(3, ap),
  },
  {
    name: "pauseExperiment",
    action: "experiment.pause",
    method: "POST",
    path: `environments/${ENV_KEY}/experiments/3/pause/`,
    status: 200,
    response: { ...summary, status: "paused" },
    call: (a, ap) => a.pauseExperiment(3, ap),
  },
  {
    name: "completeExperiment",
    action: "experiment.complete",
    method: "POST",
    path: `environments/${ENV_KEY}/experiments/3/complete/`,
    status: 200,
    response: { ...summary, status: "completed", rollout_decision: "variant", rollout_variant: 21 },
    body: { rollout_decision: "variant", rollout_variant: 21 },
    call: (a, ap) => a.completeExperiment(3, { rollout_decision: "variant", rollout_variant: 21 }, ap),
  },
];

describe("read endpoints", () => {
  it("sends Api-Key auth, substitutes the env key, and audits with the {env} placeholder and no secrets", async () => {
    const t = setup(() => jsonResponse(200, []));
    await t.admin.listWarehouseConnections();
    const req = t.calls[0]!;
    expect(req.method).toBe("GET");
    expect(req.url.origin + req.url.pathname).toBe(`http://flagsmith.test/api/v1/environments/${ENV_KEY}/warehouse-connections/`);
    expect(req.headers["authorization"]).toBe(`Api-Key ${ORG_KEY}`);
    expect(t.audit.events).toHaveLength(1);
    const ev = t.audit.events[0]!;
    expect(ev.type).toBe("flagsmith.call");
    expect(ev.experimentKey).toBe(TARGET);
    expect(ev.data).toMatchObject({ method: "GET", path: "environments/{env}/warehouse-connections/", status: 200 });
    const dump = JSON.stringify(t.audit.events);
    expect(dump).not.toContain(ORG_KEY);
    expect(dump).not.toContain(ENV_KEY);
  });

  it("listWarehouseConnections validates and returns the array", async () => {
    const t = setup(() => jsonResponse(200, [{ id: 1, warehouse_type: "postgres", status: "connected", config: { source: "flagsmith_database" } }]));
    const list = await t.admin.listWarehouseConnections();
    expect(list[0]?.status).toBe("connected");
  });

  it("findFeature returns the exact-name match only, following pagination", async () => {
    const t = setup((req) => {
      const page = req.url.searchParams.get("page");
      if (!page) return jsonResponse(200, { count: 3, next: "x?page=2", previous: null, results: [{ id: 1, name: "checkout_cta_copy_v2" }] });
      return jsonResponse(200, { count: 3, next: null, previous: null, results: [{ id: 2, name: "checkout_cta_copy" }] });
    });
    const f = await t.admin.findFeature("checkout_cta_copy");
    expect(f?.id).toBe(2);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[0]?.url.searchParams.get("search")).toBe("checkout_cta_copy");
    expect(t.calls[0]?.path).toBe("projects/7/features/");
  });

  it("findFeature returns null when nothing matches exactly, and accepts a bare array", async () => {
    const t = setup(() => jsonResponse(200, [{ id: 1, name: "other" }]));
    expect(await t.admin.findFeature("checkout_cta_copy")).toBeNull();
  });

  it("createMvOption refuses a body whose feature differs from the URL feature and a body without feature (nothing is sent)", async () => {
    const t = setup(() => jsonResponse(201, mv));
    const good = { type: "unicode", string_value: "x", key: "x", default_percentage_allocation: 0 } as const;
    await expect(t.admin.createMvOption(11, { ...good, feature: 12 }, approval("mv_option.create"))).rejects.toThrow(/must equal the feature id/);
    // @ts-expect-error `feature` is required by the contract (live-verified: 400 without it)
    await expect(t.admin.createMvOption(11, good, approval("mv_option.create"))).rejects.toThrow();
    expect(t.calls).toHaveLength(0);
  });

  it("listMvOptions reads GET projects/{pid}/features/{fid}/mv-options/", async () => {
    const t = setup(() => jsonResponse(200, [mv]));
    const opts = await t.admin.listMvOptions(11);
    expect(opts[0]?.key).toBe("buy_now");
    expect(t.calls[0]?.path).toBe("projects/7/features/11/mv-options/");
  });

  it("findMetricByName uses ?q= and page_size and matches the exact name", async () => {
    const t = setup(() => jsonResponse(200, { count: 2, next: null, results: [{ ...metric, name: "Checkout completed 2" }, metric] }));
    const m = await t.admin.findMetricByName("Checkout completed");
    expect(m?.id).toBe(31);
    expect(t.calls[0]?.url.searchParams.get("q")).toBe("Checkout completed");
    expect(t.calls[0]?.url.searchParams.get("page_size")).toBe("999");
    expect(t.calls[0]?.path).toBe(`environments/${ENV_KEY}/experiment-metrics/`);
  });

  it("findExperiment passes repeated status params (default created, running, paused) and matches the feature name", async () => {
    const t = setup(() =>
      jsonResponse(200, {
        count: 2,
        next: null,
        results: [
          { ...summary, id: 1, feature: { id: 9, name: "other_flag" } },
          { ...summary, id: 2, feature: { id: 11, name: "checkout_cta_copy" } },
        ],
      }),
    );
    const e = await t.admin.findExperiment("checkout_cta_copy");
    expect(e?.id).toBe(2);
    expect(t.calls[0]?.url.searchParams.getAll("status")).toEqual(["created", "running", "paused"]);
    expect(t.calls[0]?.url.searchParams.get("q")).toBe("checkout_cta_copy");
  });

  it("findExperiment resolves a numeric feature id through findFeature and ignores statuses not requested", async () => {
    const t = setup((req) => {
      if (req.path.startsWith("projects/7/features/")) return jsonResponse(200, { count: 1, next: null, results: [feature] });
      return jsonResponse(200, {
        count: 2,
        next: null,
        results: [
          { ...summary, id: 1, feature: 99, status: "completed" },
          { ...summary, id: 2, feature: 11, status: "running" },
        ],
      });
    });
    const e = await t.admin.findExperiment("checkout_cta_copy", ["running"]);
    expect(e?.id).toBe(2);
  });

  it("findExperiment returns null when none match", async () => {
    const t = setup(() => jsonResponse(200, { count: 0, next: null, results: [] }));
    expect(await t.admin.findExperiment("checkout_cta_copy")).toBeNull();
  });

  it("listExperiments forwards q, statuses, page and page_size", async () => {
    const t = setup(() => jsonResponse(200, { count: 0, next: null, previous: null, results: [], status_counts: { created: 0 } }));
    const page = await t.admin.listExperiments({ q: "x", statuses: ["running", "paused"], page: 2, pageSize: 10 });
    expect(page.count).toBe(0);
    const u = t.calls[0]!.url;
    expect(u.searchParams.getAll("status")).toEqual(["running", "paused"]);
    expect(u.searchParams.get("page")).toBe("2");
    expect(u.searchParams.get("page_size")).toBe("10");
    expect(u.searchParams.get("q")).toBe("x");
  });

  it("getExperiment parses the detail shape", async () => {
    const t = setup(() =>
      jsonResponse(200, {
        id: 3,
        feature: { id: 11, name: "checkout_cta_copy", multivariate_options: [mv] },
        name: "checkout_cta_copy",
        status: "running",
        metrics: [attachment],
        experiment_rollout: rollout,
      }),
    );
    const d = await t.admin.getExperiment(3);
    expect(d.metrics[0]?.metric).toBe(31);
    expect(t.calls[0]?.path).toBe(`environments/${ENV_KEY}/experiments/3/`);
  });

  it("listExperimentMetrics reads a bare array", async () => {
    const t = setup(() => jsonResponse(200, [attachment]));
    const list = await t.admin.listExperimentMetrics(3);
    expect(list).toHaveLength(1);
    expect(t.calls[0]?.path).toBe(`environments/${ENV_KEY}/experiments/3/metrics/`);
  });

  it("getResults returns null results when nobody asked for a refresh", async () => {
    const t = setup(() => jsonResponse(200, { results: null }));
    expect((await t.admin.getResults(3)).results).toBeNull();
    expect(t.calls[0]?.path).toBe(`environments/${ENV_KEY}/experiments/3/results/`);
  });

  it("getResults parses a results object", async () => {
    const t = setup(() =>
      jsonResponse(200, {
        results: {
          as_of: "2026-11-26T00:00:00Z",
          last_error_at: null,
          refresh_requested_at: "2026-11-26T00:00:00Z",
          is_final: false,
          payload: { srm_p_value: null, metrics: [{ metric_id: 31, variants: { control: { n: 10, sum: 1, sum_squares: 1 } }, inference: {} }] },
        },
      }),
    );
    const r = await t.admin.getResults(3);
    expect(r.results?.payload?.metrics[0]?.variants["control"]?.n).toBe(10);
  });

  it("rejects a response that violates the contract with ContractError", async () => {
    const t = setup(() => jsonResponse(200, [{ id: "not-a-number", warehouse_type: "postgres", status: "connected" }]));
    await expect(t.admin.listWarehouseConnections()).rejects.toBeInstanceOf(ContractError);
  });

  it("rejects a 2xx non-JSON body with ContractError", async () => {
    const t = setup(() => new Response("<html>", { status: 200 }));
    await expect(t.admin.listWarehouseConnections()).rejects.toBeInstanceOf(ContractError);
  });
});

describe("refreshResults", () => {
  it("POSTs results/refresh/ with no approval, accepts the empty 202 and returns the clock time", async () => {
    const t = setup(() => emptyResponse(202));
    const r = await t.admin.refreshResults(3);
    expect(r.requestedAt).toBe("2026-11-26T00:00:00.000Z");
    expect(t.calls[0]).toMatchObject({ method: "POST", path: `environments/${ENV_KEY}/experiments/3/results/refresh/` });
    expect(t.guard.used.size).toBe(0);
  });

  it("maps 429 + Retry-After to CooldownError and does not retry", async () => {
    const t = setup(() => jsonResponse(429, { detail: "A refresh was requested recently. Try again later." }, { "Retry-After": "42" }));
    const err = await t.admin.refreshResults(3).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CooldownError);
    expect((err as CooldownError).retryAfterSeconds).toBe(42);
    expect(t.calls).toHaveLength(1);
  });

  it("falls back to the 300 s contract cooldown without Retry-After", async () => {
    const t = setup(() => jsonResponse(429, { detail: "x" }));
    const err = (await t.admin.refreshResults(3).catch((e: unknown) => e)) as CooldownError;
    expect(err.retryAfterSeconds).toBe(300);
  });

  it("400 before start is a FlagsmithApiError, not a cooldown", async () => {
    const t = setup(() => jsonResponse(400, { detail: "Cannot refresh results before the experiment starts." }));
    const err = (await t.admin.refreshResults(3).catch((e: unknown) => e)) as FlagsmithApiError;
    expect(err).toBeInstanceOf(FlagsmithApiError);
    expect(err.status).toBe(400);
    expect(err.body).toEqual({ detail: "Cannot refresh results before the experiment starts." });
  });
});

describe("parseRetryAfter", () => {
  const now = new Date("2026-11-26T00:00:00Z");
  it("parses seconds, HTTP dates, junk and zero", () => {
    expect(parseRetryAfter("120", now)).toBe(120);
    expect(parseRetryAfter("0", now)).toBe(1);
    expect(parseRetryAfter("Thu, 26 Nov 2026 00:01:30 GMT", now)).toBe(90);
    expect(parseRetryAfter("soon", now)).toBe(300);
    expect(parseRetryAfter(null, now)).toBe(300);
  });
});

describe.each(mutating)("$name (mutating)", (c) => {
  it("consumes a matching approval, sends the exact path and body, and audits the nonce", async () => {
    const t = setup(() => jsonResponse(c.status, c.response));
    const ap = approval(c.action);
    await c.call(t.admin, ap);
    const req = t.calls[0]!;
    expect(req.method).toBe(c.method);
    expect(req.path).toBe(c.path);
    expect(req.headers["authorization"]).toBe(`Api-Key ${ORG_KEY}`);
    if (c.body === undefined) expect(req.body).toBeUndefined();
    else expect(req.body).toEqual(c.body);
    expect(t.guard.used.has(ap.nonce)).toBe(true);
    expect(t.audit.events[0]?.data).toMatchObject({ approvalNonce: ap.nonce, method: c.method });
  });

  it("with a rejected approval sends NOTHING (missing)", async () => {
    const t = setup(() => jsonResponse(c.status, c.response));
    await expect(c.call(t.admin, undefined as unknown as Approval)).rejects.toMatchObject({ reason: "missing" });
    expect(t.calls).toHaveLength(0);
    expect(t.audit.events).toHaveLength(0);
  });

  it("with an approval for another action sends nothing", async () => {
    const t = setup(() => jsonResponse(c.status, c.response));
    const wrong: ApprovalAction = c.action === "experiment.start" ? "experiment.pause" : "experiment.start";
    const err = await c.call(t.admin, approval(wrong)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApprovalError);
    expect((err as ApprovalError).reason).toBe("action_mismatch");
    expect(t.calls).toHaveLength(0);
  });

  it("rejects an approval for another target, another prereg hash, an expired and a forged one", async () => {
    const t = setup(() => jsonResponse(c.status, c.response));
    await expect(c.call(t.admin, approval(c.action, { target: "other_exp" }))).rejects.toMatchObject({ reason: "target_mismatch" });
    await expect(c.call(t.admin, approval(c.action, { preregHash: "c".repeat(64) }))).rejects.toMatchObject({ reason: "prereg_hash_mismatch" });
    await expect(c.call(t.admin, approval(c.action, { issuedAt: "2026-11-25T00:00:00.000Z", ttlSeconds: 60 }))).rejects.toMatchObject({ reason: "expired" });
    await expect(c.call(t.admin, approval(c.action, { signature: "0".repeat(64) }))).rejects.toMatchObject({ reason: "bad_signature" });
    expect(t.calls).toHaveLength(0);
  });

  it("an approval is single use", async () => {
    const t = setup(() => jsonResponse(c.status, c.response));
    const ap = approval(c.action);
    await c.call(t.admin, ap);
    await expect(c.call(t.admin, ap)).rejects.toMatchObject({ reason: "nonce_reused" });
    expect(t.calls).toHaveLength(1);
  });

  it("is never retried on a 5xx (POST/PATCH are not idempotent)", async () => {
    const t = setup(() => jsonResponse(503, { detail: "down" }));
    await expect(c.call(t.admin, approval(c.action))).rejects.toMatchObject({ status: 503 });
    expect(t.calls).toHaveLength(1);
  });
});

describe("mutating guard details", () => {
  it("reads the prereg hash at call time so an amendment invalidates older approvals", async () => {
    let hash = HASH;
    const t = setup(() => jsonResponse(200, summary), { hash: () => hash });
    const old = approval("experiment.start");
    hash = "d".repeat(64); // an amendment happened after approval
    await expect(t.admin.startExperiment(3, old)).rejects.toMatchObject({ reason: "prereg_hash_mismatch" });
    expect(t.calls).toHaveLength(0);
    await t.admin.startExperiment(3, approval("experiment.start", { preregHash: hash }));
    expect(t.calls).toHaveLength(1);
  });

  it("validates request bodies BEFORE consuming the approval (a bad body does not burn the nonce)", async () => {
    const t = setup(() => jsonResponse(201, mv));
    const ap = approval("mv_option.create");
    const bad = { feature: 11, type: "unicode", string_value: "x", key: "control", default_percentage_allocation: 0 } as const;
    await expect(t.admin.createMvOption(11, bad, ap)).rejects.toBeInstanceOf(ContractError);
    expect(t.guard.used.size).toBe(0);
    expect(t.calls).toHaveLength(0);
    await t.admin.createMvOption(11, { feature: 11, type: "unicode", string_value: "x", key: "buy_now", default_percentage_allocation: 0 }, ap);
    expect(t.calls).toHaveLength(1);
  });

  it("refuses an allocation other than 0, and a complete payload that breaks the variant rule", async () => {
    const t = setup(() => jsonResponse(200, summary));
    await expect(
      t.admin.createMvOption(11, { feature: 11, type: "unicode", string_value: "x", key: "a", default_percentage_allocation: 50 as 0 }, approval("mv_option.create")),
    ).rejects.toBeInstanceOf(ContractError);
    await expect(t.admin.completeExperiment(3, { rollout_decision: "variant" }, approval("experiment.complete"))).rejects.toBeInstanceOf(ContractError);
    await expect(t.admin.completeExperiment(3, { rollout_decision: "control", rollout_variant: 1 }, approval("experiment.complete"))).rejects.toBeInstanceOf(ContractError);
    expect(t.calls).toHaveLength(0);
  });

  it("rejects non-integer ids", async () => {
    const t = setup(() => jsonResponse(200, summary));
    await expect(t.admin.getExperiment(1.5)).rejects.toBeInstanceOf(ContractError);
  });
});

describe("retries and errors", () => {
  it("retries an idempotent GET on 503 with backoff and then succeeds", async () => {
    const t = setup((_req, i) => (i < 2 ? jsonResponse(503, { detail: "busy" }) : jsonResponse(200, [])));
    await t.admin.listWarehouseConnections();
    expect(t.calls).toHaveLength(3);
    expect(t.clock.sleeps).toEqual([250, 500]);
  });

  it("gives up after 3 attempts with a FlagsmithApiError carrying the last status", async () => {
    const t = setup(() => jsonResponse(502, { detail: "bad gateway" }));
    await expect(t.admin.listWarehouseConnections()).rejects.toMatchObject({ status: 502, method: "GET" });
    expect(t.calls).toHaveLength(3);
  });

  it("retries a network failure on GET and reports status 0 when it persists", async () => {
    let n = 0;
    const stub = stubFetch(() => {
      n++;
      throw new TypeError(`fetch failed for ${ORG_KEY}`);
    });
    const clock = makeClock();
    const admin = createFlagsmithAdmin(
      { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
      { experimentKey: TARGET, preregHash: () => HASH, guard: makeGuard(), audit: makeAudit(), clock, fetch: stub.fetch },
    );
    const err = (await admin.listWarehouseConnections().catch((e: unknown) => e)) as FlagsmithApiError;
    expect(n).toBe(3);
    expect(err.status).toBe(0);
    expect(err.message).not.toContain(ORG_KEY);
  });

  it("does not retry a 404 and surfaces the (scrubbed) body", async () => {
    const t = setup(() => jsonResponse(404, { detail: `Not found ${ORG_KEY}` }));
    const err = (await t.admin.getExperiment(99).catch((e: unknown) => e)) as FlagsmithApiError;
    expect(err).toBeInstanceOf(FlagsmithApiError);
    expect(err.status).toBe(404);
    expect(t.calls).toHaveLength(1);
    expect(JSON.stringify(err.body)).not.toContain(ORG_KEY);
    expect(err.path).toBe("environments/{env}/experiments/99/");
    expect(t.audit.events[0]?.data).toMatchObject({ status: 404, error: "HTTP 404" });
    expect(JSON.stringify(t.audit.events)).not.toContain(ORG_KEY);
  });

  it("maps a 429 on any endpoint to CooldownError", async () => {
    const t = setup(() => jsonResponse(429, { detail: "throttled" }, { "Retry-After": "7" }));
    await expect(t.admin.listWarehouseConnections()).rejects.toMatchObject({ retryAfterSeconds: 7 });
    expect(t.calls).toHaveLength(1);
  });

  it("normalises a base URL without a trailing slash", async () => {
    const stub = stubFetch(() => jsonResponse(200, []));
    const admin = createFlagsmithAdmin(
      { apiUrl: "http://flagsmith.test/api/v1", orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
      { experimentKey: TARGET, preregHash: () => HASH, guard: makeGuard(), audit: makeAudit(), clock: makeClock(), fetch: stub.fetch },
    );
    await admin.listWarehouseConnections();
    expect(stub.calls[0]?.url.pathname).toBe(`/api/v1/environments/${ENV_KEY}/warehouse-connections/`);
  });
});

describe("audit redaction of request bodies", () => {
  it("keeps variant keys and events but masks anything secret-named and any echoed key value", async () => {
    const t = setup(() => jsonResponse(201, mv));
    await t.admin.createMvOption(11, { feature: 11, type: "unicode", string_value: `copy ${ORG_KEY}`, key: "buy_now", default_percentage_allocation: 0 }, approval("mv_option.create"));
    const data = t.audit.events[0]!.data as { requestBody: { key: string; string_value: string } };
    expect(data.requestBody.key).toBe("buy_now");
    expect(data.requestBody.string_value).not.toContain(ORG_KEY);
    expect(data.requestBody.string_value).toContain("[REDACTED]");
  });
});
