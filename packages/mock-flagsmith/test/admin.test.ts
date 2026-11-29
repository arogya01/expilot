import {
  ExperimentDetailSchema,
  ExperimentSummarySchema,
  FlagsmithFeatureSchema,
  FlagsmithMetricSchema,
  FlagsmithResultsSchema,
  MultivariateOptionSchema,
  WarehouseConnectionSchema,
  ExperimentMetricAttachmentSchema,
  paginated,
} from "@expilot/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManualClock, startMockFlagsmith, type MockFlagsmithHandle } from "../src/index.js";
import { adminClient, postEvents, seedExperiment, type Admin } from "./helpers.js";

let h: MockFlagsmithHandle;
let a: Admin;

beforeEach(async () => {
  h = await startMockFlagsmith();
  a = adminClient(h);
});
afterEach(async () => {
  await h.close();
});

describe("handle", () => {
  it("exposes contract-shaped urls and keys", () => {
    expect(h.apiUrl).toMatch(/\/api\/v1\/$/);
    expect(h.eventsApiUrl).toMatch(/\/api\/$/);
    expect(h.eventsApiUrl).not.toMatch(/\/api\/v1\/$/);
    expect(h.environmentKey).toBeTruthy();
    expect(h.serverKey.startsWith("ser.")).toBe(true);
  });

  it("reset() drops data and re-seeds the warehouse", async () => {
    await seedExperiment(h);
    h.reset();
    expect(h.state.features).toHaveLength(0);
    expect(h.state.experiments).toHaveLength(0);
    const list = await a.get(a.env("warehouse-connections/"));
    expect(list.body).toHaveLength(1);
  });
});

describe("auth and gate", () => {
  it("401 without or with a wrong Api-Key", async () => {
    const none = adminClient(h, { key: null });
    expect((await none.get(none.env("experiments/"))).status).toBe(401);
    expect((await none.get(`${h.url}/api/v1/environments/`)).status).toBe(401);
    const bad = adminClient(h, { key: "nope" });
    expect((await bad.get(bad.env("experiments/"))).status).toBe(401);
    const wrongPrefix = await fetch(a.env("experiments/"), { headers: { authorization: `Token ${h.orgApiKey}` } });
    expect(wrongPrefix.status).toBe(401);
  });

  it("403 for an unknown environment key", async () => {
    const res = await a.get(`${h.url}/api/v1/environments/not-the-env/experiments/`);
    expect(res.status).toBe(403);
  });

  it("403 on experimentation endpoints when EXPERIMENTATION_ENABLED is off, but features still work", async () => {
    const off = await startMockFlagsmith({ experimentationEnabled: false });
    try {
      const c = adminClient(off);
      expect((await c.get(c.env("experiments/"))).status).toBe(403);
      expect((await c.get(c.env("warehouse-connections/"))).status).toBe(403);
      expect((await c.get(c.env("experiment-metrics/"))).status).toBe(403);
      expect((await c.get(c.project("features/"))).status).toBe(200);
    } finally {
      await off.close();
    }
  });

  it("404 for a wrong project id", async () => {
    expect((await a.get(`${h.url}/api/v1/projects/999/features/`)).status).toBe(404);
  });
});

describe("warehouse connections", () => {
  it("is seeded with a connected postgres flagsmith_database connection", async () => {
    const res = await a.get(a.env("warehouse-connections/"));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const parsed = WarehouseConnectionSchema.parse(res.body[0]);
    expect(parsed.warehouse_type).toBe("postgres");
    expect(parsed.status).toBe("connected");
    expect(parsed.config).toEqual({ source: "flagsmith_database" });
  });

  it("can be started without a seeded connection, then created once (409 on the second)", async () => {
    const bare = await startMockFlagsmith({ seedWarehouseConnection: false });
    try {
      const c = adminClient(bare);
      expect((await c.get(c.env("warehouse-connections/"))).body).toEqual([]);
      const body = { warehouse_type: "postgres", config: { source: "flagsmith_database" } };
      const created = await c.post(c.env("warehouse-connections/"), body);
      expect(created.status).toBe(201);
      WarehouseConnectionSchema.parse(created.body);
      const dup = await c.post(c.env("warehouse-connections/"), body);
      expect(dup.status).toBe(409);
      expect(dup.body).toEqual({ detail: "This environment already has an active warehouse connection." });
    } finally {
      await bare.close();
    }
  });

  it("rejects bodies other than the self-hosted shape with DRF field errors", async () => {
    const bare = await startMockFlagsmith({ seedWarehouseConnection: false });
    try {
      const c = adminClient(bare);
      const res = await c.post(c.env("warehouse-connections/"), { warehouse_type: "snowflake", config: {} });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty("warehouse_type");
    } finally {
      await bare.close();
    }
  });

  it("deleting the connection stops event ingestion (404) and makes results fail", async () => {
    const s = await seedExperiment(h);
    const id = h.state.warehouses[0]!.id;
    expect((await a.del(a.env(`warehouse-connections/${id}/`))).status).toBe(204);
    const ev = await postEvents(h, [{ event: "x", timestamp: Date.now() }]);
    expect(ev.status).toBe(404);
    expect(ev.body).toEqual({ detail: "This environment does not store events in Flagsmith." });
    expect((await a.post(a.env(`experiments/${s.experimentId}/results/refresh/`))).status).toBe(202);
    const results = await a.get(a.env(`experiments/${s.experimentId}/results/`));
    expect(results.body.results.last_error_at).not.toBeNull();
    expect(results.body.results.as_of).toBeNull();
    expect(results.body.results.payload).toBeNull();
  });
});

describe("features and MV options", () => {
  it("creates and finds a feature by exact search, paginated", async () => {
    const created = await a.post(a.project("features/"), { name: "checkout_cta_copy", initial_value: "Checkout", default_enabled: true });
    expect(created.status).toBe(201);
    FlagsmithFeatureSchema.parse(created.body);
    expect(created.body.type).toBe("STANDARD");
    const list = await a.get(a.project("features/?search=checkout"));
    paginated(FlagsmithFeatureSchema).parse(list.body);
    expect(list.body.count).toBe(1);
    expect((await a.get(a.project("features/?search=zzz"))).body.count).toBe(0);
  });

  it("rejects a duplicate feature name and unknown fields", async () => {
    await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true });
    const dup = await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true });
    expect(dup.status).toBe(400);
    const extra = await a.post(a.project("features/"), { name: "g", initial_value: "x", default_enabled: true, multivariate_options: [] });
    expect(extra.status).toBe(400);
  });

  it("flips the feature to MULTIVARIATE on the first option and validates keys", async () => {
    const f = (await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true })).body;
    const url = a.project(`features/${f.id}/mv-options/`);
    const first = await a.post(url, { feature: f.id, type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 });
    expect(first.status).toBe(201);
    MultivariateOptionSchema.parse(first.body);
    expect(first.body.key).toBe("a");
    expect((await a.get(a.project(`features/${f.id}/`))).body.type).toBe("MULTIVARIATE");

    const control = await a.post(url, { feature: f.id, type: "unicode", string_value: "B", key: "control", default_percentage_allocation: 0 });
    expect(control.status).toBe(400);
    expect(JSON.stringify(control.body)).toContain("reserved variant key");
    const dupKey = await a.post(url, { feature: f.id, type: "unicode", string_value: "B", key: "a", default_percentage_allocation: 0 });
    expect(dupKey.status).toBe(400);
    const badSlug = await a.post(url, { feature: f.id, type: "unicode", string_value: "B", key: "has space", default_percentage_allocation: 0 });
    expect(badSlug.status).toBe(400);
    const wrongField = await a.post(url, { feature: f.id, type: "int", string_value: "B", key: "c", default_percentage_allocation: 0 });
    expect(wrongField.status).toBe(400);
    expect(wrongField.body).toHaveProperty("integer_value");
    const intOption = await a.post(url, { feature: f.id, type: "int", integer_value: 7, key: "c", default_percentage_allocation: 0 });
    expect(intOption.status).toBe(201);
    expect(intOption.body.integer_value).toBe(7);
  });

  it("requires `feature` in the mv-options body and it must match the URL (live-verified on v2.295.2)", async () => {
    const f = (await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true })).body;
    const url = a.project(`features/${f.id}/mv-options/`);
    const missing = await a.post(url, { type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ feature: ["This field is required."] });
    const wrong = await a.post(url, { feature: f.id + 999, type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toHaveProperty("feature");
    const ok = await a.post(url, { feature: f.id, type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 });
    expect(ok.status).toBe(201);
    expect(ok.body.feature).toBe(f.id);
  });

  it("reproduces the default_percentage_allocation=100 trap: the second option fails unless 0 is sent", async () => {
    const f = (await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true })).body;
    const url = a.project(`features/${f.id}/mv-options/`);
    const first = await a.post(url, { feature: f.id, type: "unicode", string_value: "A", key: "a" });
    expect(first.status).toBe(201);
    expect(first.body.default_percentage_allocation).toBe(100);
    const second = await a.post(url, { feature: f.id, type: "unicode", string_value: "B", key: "b" });
    expect(second.status).toBe(400);
    expect(JSON.stringify(second.body)).toContain("Invalid percentage allocation");
  });

  it("lists mv-options as an array by default and paginated on request", async () => {
    const s = await seedExperiment(h, { start: false });
    const arr = await a.get(a.project(`features/${s.featureId}/mv-options/`));
    expect(Array.isArray(arr.body)).toBe(true);
    const pag = await startMockFlagsmith({ mvOptionsListShape: "paginated" });
    try {
      const c = adminClient(pag);
      const f = (await c.post(c.project("features/"), { name: "f", initial_value: "x", default_enabled: true })).body;
      await c.post(c.project(`features/${f.id}/mv-options/`), { feature: f.id, type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 });
      const list = await c.get(c.project(`features/${f.id}/mv-options/`));
      expect(list.body.count).toBe(1);
      expect(list.body.results[0].key).toBe("a");
    } finally {
      await pag.close();
    }
  });
});

describe("metrics catalogue", () => {
  it("applies DRF defaults, allows duplicates and paginates with q", async () => {
    const m = await a.post(a.env("experiment-metrics/"), { name: "m0", definition: { version: 1, event: "e0" } });
    expect(m.status).toBe(201);
    FlagsmithMetricSchema.parse(m.body);
    expect(m.body.aggregation).toBe("mean");
    expect(m.body.direction).toBe("up");
    const dup = await a.post(a.env("experiment-metrics/"), { name: "m0", definition: { version: 1, event: "e0" } });
    expect(dup.status).toBe(201);
    for (let i = 1; i <= 10; i += 1) await a.post(a.env("experiment-metrics/"), { name: `m${i}`, definition: { version: 1, event: `e${i}` } });
    const page1 = await a.get(a.env("experiment-metrics/"));
    paginated(FlagsmithMetricSchema).parse(page1.body);
    expect(page1.body.count).toBe(12);
    expect(page1.body.results).toHaveLength(10);
    expect(page1.body.next).toContain("page=2");
    expect(page1.body.previous).toBeNull();
    const page2 = await a.get(page1.body.next);
    expect(page2.body.results).toHaveLength(2);
    expect(page2.body.previous).toContain("page=1");
    expect((await a.get(a.env("experiment-metrics/?page=9"))).status).toBe(404);
    expect((await a.get(a.env("experiment-metrics/?q=m1"))).body.count).toBe(2); // m1, m10
    expect((await a.get(a.env("experiment-metrics/?page_size=5"))).body.results).toHaveLength(5);
  });

  it("validates the definition", async () => {
    const wrongVersion = await a.post(a.env("experiment-metrics/"), { name: "m", definition: { version: 2, event: "e" } });
    expect(wrongVersion.status).toBe(400);
    expect(wrongVersion.body).toHaveProperty(["definition.version"]);
    const blankEvent = await a.post(a.env("experiment-metrics/"), { name: "m", definition: { version: 1, event: "" } });
    expect(blankEvent.status).toBe(400);
    const bad = await a.post(a.env("experiment-metrics/"), { name: "m", aggregation: "median", definition: { version: 1, event: "e" } });
    expect(bad.status).toBe(400);
  });

  it("refuses to delete a metric attached to an active experiment (409)", async () => {
    const s = await seedExperiment(h);
    const res = await a.del(a.env(`experiment-metrics/${s.primaryMetricId}/`));
    expect(res.status).toBe(409);
    expect(res.body.detail).toContain("Cannot delete a metric attached to an active experiment");
    await a.post(a.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "control" });
    expect((await a.del(a.env(`experiment-metrics/${s.primaryMetricId}/`))).status).toBe(204);
  });

  it("lists the experiments a metric is attached to", async () => {
    const s = await seedExperiment(h);
    const m = await a.get(a.env(`experiment-metrics/${s.primaryMetricId}/`));
    expect(m.body.experiments).toEqual([{ id: s.experimentId, name: "checkout_cta_copy", status: "running" }]);
  });
});

describe("experiment create and read", () => {
  it("returns contract shapes and keeps the primary metric first", async () => {
    const s = await seedExperiment(h, { start: false });
    const detail = await a.get(a.env(`experiments/${s.experimentId}/`));
    expect(detail.status).toBe(200);
    const parsed = ExperimentDetailSchema.parse(detail.body);
    expect(parsed.status).toBe("created");
    expect(parsed.metrics.map((m) => m.metric)).toEqual([s.primaryMetricId, s.guardrailMetricId]);
    expect(parsed.metrics[0]!.id).not.toBe(parsed.metrics[0]!.metric); // attachment id != metric id
    expect(parsed.feature.multivariate_options.map((o) => o.key)).toEqual(["buy_now"]);
    expect(parsed.experiment_rollout?.enabled).toBe(false);
    expect(parsed.experiment_rollout?.multivariate_feature_state_values).toEqual([
      { multivariate_feature_option: s.buyNowId, percentage_allocation: 50 },
    ]);
    const atts = await a.get(a.env(`experiments/${s.experimentId}/metrics/`));
    atts.body.forEach((x: unknown) => ExperimentMetricAttachmentSchema.parse(x));
  });

  it("create returns the write shape with an integer feature id; list expands the feature", async () => {
    const s = await seedExperiment(h, { start: false });
    const list = await a.get(a.env("experiments/?q=checkout"));
    paginated(ExperimentSummarySchema).parse(list.body);
    expect(list.body.results[0].feature).toEqual({ id: s.featureId, name: s.featureName });
    expect(list.body.status_counts).toEqual({ created: 1, running: 0, paused: 0, completed: 0 });
    const filtered = await a.get(a.env("experiments/?status=running&status=paused"));
    expect(filtered.body.count).toBe(0);
    expect((await a.get(a.env("experiments/?status=bogus"))).status).toBe(400);
  });

  it("rejects a non-multivariate feature, unknown metric, bad rollout and unknown fields", async () => {
    const plain = (await a.post(a.project("features/"), { name: "plain", initial_value: "x", default_enabled: true })).body;
    const metric = (await a.post(a.env("experiment-metrics/"), { name: "m", definition: { version: 1, event: "e" } })).body;
    const rollout = { enabled: false, rollout_percentage: 100, feature_state_value: { type: "string", value: "x" }, multivariate_feature_state_values: [] };
    const nonMv = await a.post(a.env("experiments/"), { feature: plain.id, name: "x", metrics: [{ metric: metric.id, expected_direction: "increase" }], experiment_rollout: rollout });
    expect(nonMv.status).toBe(400);
    expect(JSON.stringify(nonMv.body)).toContain("Experiments can only be created for multivariate flags.");

    const s = await seedExperiment(h, { start: false, featureName: "mv" });
    const unknownMetric = await a.post(a.env("experiments/"), { feature: s.featureId, name: "x", metrics: [{ metric: 99999, expected_direction: "increase" }], experiment_rollout: rollout });
    expect(unknownMetric.status).toBe(400); // field validation runs before the 409 slot check
    const missingFeature = await a.post(a.env("experiments/"), { feature: 424242, name: "x", metrics: [{ metric: metric.id, expected_direction: "increase" }], experiment_rollout: rollout });
    expect(missingFeature.status).toBe(400);
    const noRollout = await a.post(a.env("experiments/"), { feature: s.featureId, name: "x", metrics: [{ metric: metric.id, expected_direction: "increase" }] });
    expect(noRollout.status).toBe(400);
    expect(noRollout.body).toHaveProperty("experiment_rollout");
    const noMetrics = await a.post(a.env("experiments/"), { feature: s.featureId, name: "x", metrics: [], experiment_rollout: rollout });
    expect(noMetrics.status).toBe(400);
  });

  it("validates rollout weights against the feature's options", async () => {
    const f = (await a.post(a.project("features/"), { name: "f", initial_value: "x", default_enabled: true })).body;
    const o1 = (await a.post(a.project(`features/${f.id}/mv-options/`), { feature: f.id, type: "unicode", string_value: "A", key: "a", default_percentage_allocation: 0 })).body;
    const metric = (await a.post(a.env("experiment-metrics/"), { name: "m", definition: { version: 1, event: "e" } })).body;
    const make = (mv: unknown[]) =>
      a.post(a.env("experiments/"), {
        feature: f.id,
        name: "x",
        metrics: [{ metric: metric.id, expected_direction: "increase" }],
        experiment_rollout: { enabled: false, rollout_percentage: 100, feature_state_value: { type: "string", value: "x" }, multivariate_feature_state_values: mv },
      });
    expect((await make([{ multivariate_feature_option: o1.id, percentage_allocation: 101 }])).status).toBe(400);
    expect((await make([{ multivariate_feature_option: 987654, percentage_allocation: 10 }])).status).toBe(400);
    expect((await make([{ multivariate_feature_option: o1.id, percentage_allocation: 10 }, { multivariate_feature_option: o1.id, percentage_allocation: 10 }])).status).toBe(400);
    expect((await make([{ multivariate_feature_option: o1.id, percentage_allocation: 50 }])).status).toBe(201);
  });

  it("409s a second non-completed experiment for the same feature, and frees the slot on complete", async () => {
    const s = await seedExperiment(h, { start: false });
    const body = {
      feature: s.featureId,
      name: "again",
      metrics: [{ metric: s.primaryMetricId, expected_direction: "increase" }],
      experiment_rollout: { enabled: false, rollout_percentage: 100, feature_state_value: { type: "string", value: "Checkout" }, multivariate_feature_state_values: [{ multivariate_feature_option: s.buyNowId, percentage_allocation: 50 }] },
    };
    const conflict = await a.post(a.env("experiments/"), body);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ detail: "An active experiment already exists for this feature." });
    await a.post(a.env(`experiments/${s.experimentId}/start/`));
    await a.post(a.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "control" });
    expect((await a.post(a.env("experiments/"), body)).status).toBe(201);
  });

  it("PATCH accepts only name and hypothesis; DELETE refuses a running experiment", async () => {
    const s = await seedExperiment(h);
    const ok = await a.patch(a.env(`experiments/${s.experimentId}/`), { name: "renamed", hypothesis: "h2" });
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe("renamed");
    expect(ok.body.feature).toBe(s.featureId);
    for (const extra of [{ feature: 1 }, { metrics: [] }, { experiment_rollout: {} }]) {
      expect((await a.patch(a.env(`experiments/${s.experimentId}/`), extra)).status).toBe(400);
    }
    const del = await a.del(a.env(`experiments/${s.experimentId}/`));
    expect(del.status).toBe(400);
    expect(del.body).toEqual({ detail: "Cannot delete a running experiment. Pause or complete it first." });
    await a.post(a.env(`experiments/${s.experimentId}/pause/`));
    expect((await a.del(a.env(`experiments/${s.experimentId}/`))).status).toBe(204);
    expect((await a.get(a.env(`experiments/${s.experimentId}/`))).status).toBe(404);
  });

  it("returns 404 for unknown or non-numeric ids", async () => {
    expect((await a.get(a.env("experiments/99999/"))).status).toBe(404);
    expect((await a.get(a.env("experiments/abc/"))).status).toBe(404);
  });

  it("attaches, patches and detaches experiment metrics with the contract's errors", async () => {
    const s = await seedExperiment(h, { start: false });
    const extra = (await a.post(a.env("experiment-metrics/"), { name: "extra", aggregation: "count", definition: { version: 1, event: "extra" } })).body;
    const dup = await a.post(a.env(`experiments/${s.experimentId}/metrics/`), { metric: s.primaryMetricId, expected_direction: "increase" });
    expect(dup.status).toBe(400);
    const missing = await a.post(a.env(`experiments/${s.experimentId}/metrics/`), { metric: 99999, expected_direction: "increase" });
    expect(missing.status).toBe(400);
    const added = await a.post(a.env(`experiments/${s.experimentId}/metrics/`), { metric: extra.id, expected_direction: "decrease" });
    expect(added.status).toBe(201);
    ExperimentMetricAttachmentSchema.parse(added.body);
    const patched = await a.patch(a.env(`experiments/${s.experimentId}/metrics/${added.body.id}/`), { expected_direction: "not_decrease" });
    expect(patched.body.expected_direction).toBe("not_decrease");
    await a.post(a.env(`experiments/${s.experimentId}/start/`));
    await a.post(a.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "control" });
    expect((await a.del(a.env(`experiments/${s.experimentId}/metrics/${added.body.id}/`))).body).toEqual({ detail: "Cannot detach metrics from a completed experiment." });
    expect((await a.post(a.env(`experiments/${s.experimentId}/metrics/`), { metric: extra.id, expected_direction: "increase" })).status).toBe(400);
  });
});

describe("status transitions", () => {
  const url = (id: number, action: string) => a.env(`experiments/${id}/${action}/`);

  it("created -> running -> paused -> running -> completed, with real error statuses elsewhere", async () => {
    const s = await seedExperiment(h, { start: false });
    const id = s.experimentId;
    const illegal = { detail: "Unable to transition experiment status." };

    expect((await a.post(url(id, "pause"))).body).toEqual(illegal);
    expect((await a.post(url(id, "complete"), { rollout_decision: "control" })).status).toBe(400);

    const started = await a.post(url(id, "start"));
    expect(started.status).toBe(200);
    expect(ExperimentSummarySchema.parse(started.body).status).toBe("running");
    const startedAt = started.body.started_at;
    expect(startedAt).not.toBeNull();
    expect((await a.post(url(id, "start"))).body).toEqual(illegal); // already running

    const paused = await a.post(url(id, "pause"));
    expect(paused.body.status).toBe("paused");
    expect((await a.post(url(id, "pause"))).status).toBe(400);

    const resumed = await a.post(url(id, "start"));
    expect(resumed.body.status).toBe("running");
    expect(resumed.body.started_at).toBe(startedAt); // set only the first time

    const done = await a.post(url(id, "complete"), { rollout_decision: "control" });
    expect(done.body.status).toBe("completed");
    expect(done.body.ended_at).not.toBeNull();
    expect(done.body.rollout_decision).toBe("control");
    for (const action of ["start", "pause"]) expect((await a.post(url(id, action))).status).toBe(400);
    expect((await a.post(url(id, "complete"), { rollout_decision: "control" })).status).toBe(400);
  });

  it("can complete a paused experiment", async () => {
    const s = await seedExperiment(h);
    await a.post(url(s.experimentId, "pause"));
    const done = await a.post(url(s.experimentId, "complete"), { rollout_decision: "disable" });
    expect(done.status).toBe(200);
    expect(done.body.rollout_decision).toBe("disable");
  });

  it("validates the complete payload: variant id is required iff decision=variant and must belong to the feature", async () => {
    const s = await seedExperiment(h);
    const complete = (body: unknown) => a.post(url(s.experimentId, "complete"), body);
    expect((await complete({ rollout_decision: "variant" })).status).toBe(400);
    expect((await complete({ rollout_decision: "control", rollout_variant: s.buyNowId })).status).toBe(400);
    expect((await complete({ rollout_decision: "variant", rollout_variant: 12345 })).status).toBe(400);
    expect((await complete({ rollout_decision: "variant", rollout_variant: "buy_now" })).status).toBe(400); // key, not id
    expect((await complete({ rollout_decision: "bogus" })).status).toBe(400);
    expect((await a.get(a.env(`experiments/${s.experimentId}/`))).body.status).toBe("running"); // nothing changed
    const ok = await complete({ rollout_decision: "variant", rollout_variant: s.buyNowId });
    expect(ok.status).toBe(200);
    expect(ok.body.rollout_variant).toBe(s.buyNowId);
  });

  it("start flips a disabled rollout override on", async () => {
    const s = await seedExperiment(h, { start: false });
    expect((await a.get(a.env(`experiments/${s.experimentId}/`))).body.experiment_rollout.enabled).toBe(false);
    await a.post(url(s.experimentId, "start"));
    expect((await a.get(a.env(`experiments/${s.experimentId}/`))).body.experiment_rollout.enabled).toBe(true);
  });

  it("PATCH rollout updates the rollout and is refused once completed", async () => {
    const s = await seedExperiment(h);
    const rollout = { enabled: true, rollout_percentage: 20, feature_state_value: { type: "string", value: "Checkout" }, multivariate_feature_state_values: [{ multivariate_feature_option: s.buyNowId, percentage_allocation: 30 }] };
    const res = await a.patch(a.env(`experiments/${s.experimentId}/rollout/`), rollout);
    expect(res.status).toBe(200);
    expect((await a.get(a.env(`experiments/${s.experimentId}/`))).body.experiment_rollout.rollout_percentage).toBe(20);
    await a.post(url(s.experimentId, "complete"), { rollout_decision: "control" });
    expect((await a.patch(a.env(`experiments/${s.experimentId}/rollout/`), rollout)).status).toBe(400);
  });
});

describe("results refresh cooldown", () => {
  it("400 before start; first refresh 202 with an empty body; 429 + Retry-After inside the window; 202 after it", async () => {
    const clock = createManualClock(new Date("2026-11-26T10:00:00Z"));
    const m = await startMockFlagsmith({ clock });
    try {
      const c = adminClient(m);
      const s = await seedExperiment(m, { start: false });
      const refresh = () => c.post(c.env(`experiments/${s.experimentId}/results/refresh/`));

      const early = await refresh();
      expect(early.status).toBe(400);
      expect(early.body).toEqual({ detail: "Cannot refresh results before the experiment starts." });
      expect((await c.get(c.env(`experiments/${s.experimentId}/results/`))).body).toEqual({ results: null });

      await c.post(c.env(`experiments/${s.experimentId}/start/`));
      const first = await refresh();
      expect(first.status).toBe(202);
      expect(first.text).toBe("");

      const blocked = await refresh();
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ detail: "A refresh was requested recently. Try again later." });
      expect(blocked.headers.get("retry-after")).toBe("300");

      clock.advance(100_000);
      const still = await refresh();
      expect(still.status).toBe(429);
      expect(still.headers.get("retry-after")).toBe("200");

      clock.advance(199_000);
      expect((await refresh()).status).toBe(429);
      expect((await refresh()).headers.get("retry-after")).toBe("1");

      clock.advance(1_000);
      expect((await refresh()).status).toBe(202);
    } finally {
      await m.close();
    }
  });

  it("honours a configurable cooldown", async () => {
    const clock = createManualClock(new Date("2026-11-26T10:00:00Z"));
    const m = await startMockFlagsmith({ clock, cooldownSeconds: 5 });
    try {
      const c = adminClient(m);
      const s = await seedExperiment(m);
      const refresh = () => c.post(c.env(`experiments/${s.experimentId}/results/refresh/`));
      expect((await refresh()).status).toBe(202);
      const blocked = await refresh();
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBe("5");
      clock.advance(5_000);
      expect((await refresh()).status).toBe(202);
    } finally {
      await m.close();
    }
  });

  it("anchors the cooldown per experiment", async () => {
    const clock = createManualClock(new Date("2026-11-26T10:00:00Z"));
    const m = await startMockFlagsmith({ clock });
    try {
      const c = adminClient(m);
      const one = await seedExperiment(m, { featureName: "one" });
      const two = await seedExperiment(m, { featureName: "two" });
      expect((await c.post(c.env(`experiments/${one.experimentId}/results/refresh/`))).status).toBe(202);
      expect((await c.post(c.env(`experiments/${two.experimentId}/results/refresh/`))).status).toBe(202);
    } finally {
      await m.close();
    }
  });

  it("results become final only after a refresh following completion, then refresh is 400", async () => {
    const clock = createManualClock(new Date("2026-11-26T10:00:00Z"));
    const m = await startMockFlagsmith({ clock, cooldownSeconds: 0 });
    try {
      const c = adminClient(m);
      const s = await seedExperiment(m);
      const refresh = () => c.post(c.env(`experiments/${s.experimentId}/results/refresh/`));
      const results = async () => (await c.get(c.env(`experiments/${s.experimentId}/results/`))).body;

      await refresh();
      FlagsmithResultsSchema.parse(await results());
      expect((await results()).results.is_final).toBe(false);

      clock.advance(1_000);
      await c.post(c.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "control" });
      expect((await results()).results.is_final).toBe(false); // computed before completion
      clock.advance(1_000);
      expect((await refresh()).status).toBe(202);
      expect((await results()).results.is_final).toBe(true);
      const final = await refresh();
      expect(final.status).toBe(400);
      expect(final.body).toEqual({ detail: "Results are final for this completed experiment." });
    } finally {
      await m.close();
    }
  });
});
