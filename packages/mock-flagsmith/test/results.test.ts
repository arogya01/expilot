import { afterEach, describe, expect, it } from "vitest";
import { createManualClock, startMockFlagsmith, type ManualClock, type MockFlagsmithHandle, type MockFlagsmithOptions } from "../src/index.js";
import { adminClient, postEvents, seedExperiment, type Admin, type RawEvent, type Seeded } from "./helpers.js";

const T0 = new Date("2026-11-26T10:00:00Z");

interface Rig {
  h: MockFlagsmithHandle;
  a: Admin;
  clock: ManualClock;
  s: Seeded;
  at: (sec: number) => number;
  exposure: (id: string, variant: string, sec: number) => RawEvent;
  event: (name: string, id: string, sec: number, value?: string | number) => RawEvent;
  send: (events: RawEvent[]) => Promise<void>;
  refresh: () => Promise<number>;
  results: () => Promise<any>;
  payload: () => Promise<any>;
  metric: (id: number) => Promise<any>;
}

const handles: MockFlagsmithHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

async function rig(opts: MockFlagsmithOptions = {}): Promise<Rig> {
  const clock = createManualClock(T0);
  const h = await startMockFlagsmith({ clock, cooldownSeconds: 0, ...opts });
  handles.push(h);
  const a = adminClient(h);
  const s = await seedExperiment(h);
  const at = (sec: number) => T0.getTime() + sec * 1000;
  const r: Rig = {
    h,
    a,
    clock,
    s,
    at,
    exposure: (id, variant, sec) => ({ event: "$flag_exposure", feature_name: s.featureName, identifier: id, value: variant, timestamp: at(sec) }),
    event: (name, id, sec, value) => ({ event: name, identifier: id, timestamp: at(sec), ...(value === undefined ? {} : { value }) }),
    send: async (events) => {
      const res = await postEvents(h, events);
      if (res.status !== 202) throw new Error(`events rejected: ${res.text}`);
    },
    refresh: async () => (await a.post(a.env(`experiments/${s.experimentId}/results/refresh/`))).status,
    results: async () => (await a.get(a.env(`experiments/${s.experimentId}/results/`))).body.results,
    payload: async () => (await r.results()).payload,
    metric: async (id) => (await r.payload()).metrics.find((m: any) => m.metric_id === id),
  };
  return r;
}

describe("attribution (contract 7.2)", () => {
  it("uses the earliest exposure, requires conversions at/after it, quarantines mixed exposures, ignores pre-start and unexposed", async () => {
    const r = await rig();
    await r.send([
      // u1: control, converts twice after exposure -> counted once (occurrence)
      r.exposure("u1", "control", 1),
      r.exposure("u1", "control", 2),
      r.event("checkout_completed", "u1", 5),
      r.event("checkout_completed", "u1", 6),
      // u2: buy_now, converts only BEFORE exposure -> not converted
      r.event("checkout_completed", "u2", 5),
      r.exposure("u2", "buy_now", 10),
      // u3: seen in both arms -> quarantined, excluded everywhere
      r.exposure("u3", "control", 1),
      r.exposure("u3", "buy_now", 2),
      r.event("checkout_completed", "u3", 8),
      // u4: exposure before the experiment started -> outside the window
      r.exposure("u4", "buy_now", -5),
      // u5: conversion without any exposure -> ignored
      r.event("checkout_completed", "u5", 5),
      // u6: converts exactly at the exposure instant -> counted (timestamp >= first exposure)
      r.exposure("u6", "buy_now", 20),
      r.event("checkout_completed", "u6", 20),
      // anonymous event (identifier null) can never join an exposure
      { event: "checkout_completed", identifier: null, timestamp: r.at(7) },
    ]);
    r.clock.advance(60_000);
    expect(await r.refresh()).toBe(202);
    const primary = await r.metric(r.s.primaryMetricId);
    expect(primary.variants.control).toEqual({ n: 1, sum: 1, sum_squares: 1 });
    expect(primary.variants.buy_now).toEqual({ n: 2, sum: 1, sum_squares: 1 });
    expect(Object.keys(primary.variants).sort()).toEqual(["buy_now", "control"]);
  });

  it("returns every arm (control and all treatments) with zero counts and hidden inference when there is no traffic", async () => {
    const r = await rig();
    await r.refresh();
    const payload = await r.payload();
    expect(payload.srm_p_value).toBeNull();
    expect(payload.metrics).toHaveLength(2);
    const primary = payload.metrics.find((m: any) => m.metric_id === r.s.primaryMetricId);
    expect(primary.variants).toEqual({ control: { n: 0, sum: 0, sum_squares: 0 }, buy_now: { n: 0, sum: 0, sum_squares: 0 } });
    expect(primary.inference).toEqual({ buy_now: null });
    expect(payload.exposures_timeseries).toEqual({ granularity: "hour", points: [] });
  });

  it("supports count, sum and mean aggregations (non-numeric values count as 0)", async () => {
    const r = await rig();
    const attach = async (name: string, aggregation: string) => {
      const m = (await r.a.post(r.a.env("experiment-metrics/"), { name, aggregation, direction: "up", definition: { version: 1, event: "purchase" } })).body;
      await r.a.post(r.a.env(`experiments/${r.s.experimentId}/metrics/`), { metric: m.id, expected_direction: "increase" });
      return m.id as number;
    };
    const [countId, sumId, meanId] = [await attach("p_count", "count"), await attach("p_sum", "sum"), await attach("p_mean", "mean")];
    await r.send([
      r.exposure("u1", "control", 1),
      r.event("purchase", "u1", 2, 10),
      r.event("purchase", "u1", 3, "abc"),
      r.event("purchase", "u1", 4, 5),
      r.exposure("u2", "buy_now", 1),
      r.event("purchase", "u2", 2, 20),
      r.exposure("u3", "buy_now", 1), // exposed, never purchases
    ]);
    r.clock.advance(10_000);
    await r.refresh();
    const count = await r.metric(countId);
    expect(count.variants.control).toEqual({ n: 1, sum: 3, sum_squares: 9 });
    expect(count.variants.buy_now).toEqual({ n: 2, sum: 1, sum_squares: 1 });
    const sum = await r.metric(sumId);
    expect(sum.variants.control).toEqual({ n: 1, sum: 15, sum_squares: 225 });
    expect(sum.variants.buy_now).toEqual({ n: 2, sum: 20, sum_squares: 400 });
    const mean = await r.metric(meanId);
    expect(mean.variants.control).toEqual({ n: 1, sum: 5, sum_squares: 25 });
    expect(mean.variants.buy_now).toEqual({ n: 2, sum: 20, sum_squares: 400 }); // no-event identity counts as 0
    expect(count.conversions_timeseries).toBeNull();
    expect(sum.conversions_timeseries).toBeNull();
  });

  it("buckets exposures and conversions by hour", async () => {
    const r = await rig();
    await r.send([
      r.exposure("u1", "control", 1),
      r.exposure("u2", "buy_now", 2),
      r.exposure("u3", "buy_now", 3601),
      r.event("checkout_completed", "u2", 3),
      r.event("checkout_completed", "u3", 3700),
    ]);
    r.clock.advance(4000_000);
    await r.refresh();
    const payload = await r.payload();
    expect(payload.exposures_timeseries.points).toEqual([
      { bucket: "2026-11-26T10:00:00Z", new_identities: { control: 1, buy_now: 1 } },
      { bucket: "2026-11-26T11:00:00Z", new_identities: { buy_now: 1 } },
    ]);
    const primary = payload.metrics.find((m: any) => m.metric_id === r.s.primaryMetricId);
    expect(primary.conversions_timeseries).toEqual({
      granularity: "hour",
      points: [
        { bucket: "2026-11-26T10:00:00Z", converted_identities: { buy_now: 1 } },
        { bucket: "2026-11-26T11:00:00Z", converted_identities: { buy_now: 1 } },
      ],
    });
  });

  it("stops counting events at ended_at and marks results final only after a post-completion refresh", async () => {
    const r = await rig();
    await r.send([r.exposure("u1", "control", 10), r.exposure("late", "buy_now", 100)]);
    r.clock.advance(50_000);
    await r.a.post(r.a.env(`experiments/${r.s.experimentId}/complete/`), { rollout_decision: "control" });
    r.clock.advance(1_000);
    await r.refresh();
    const results = await r.results();
    expect(results.is_final).toBe(true);
    // real source: as_of = ended_at once the experiment is completed, so it is EARLIER than refresh_requested_at
    expect(Date.parse(results.as_of)).toBeLessThan(Date.parse(results.refresh_requested_at));
    const primary = results.payload.metrics.find((m: any) => m.metric_id === r.s.primaryMetricId);
    expect(primary.variants.control.n).toBe(1);
    expect(primary.variants.buy_now.n).toBe(0);
  });
});

describe("inference floors and direction (via the HTTP payload)", () => {
  async function bulk(r: Rig, perArm: number, controlConv: number, treatConv: number, event = "checkout_completed") {
    const events: RawEvent[] = [];
    for (let i = 0; i < perArm; i += 1) {
      events.push(r.exposure(`c${i}`, "control", 1), r.exposure(`t${i}`, "buy_now", 1));
      if (i < controlConv) events.push(r.event(event, `c${i}`, 2));
      if (i < treatConv) events.push(r.event(event, `t${i}`, 2));
    }
    await r.send(events);
    r.clock.advance(10_000);
    await r.refresh();
  }

  it("hides inference with 49 identities per arm and shows it with 50", async () => {
    const low = await rig();
    await bulk(low, 49, 10, 20);
    expect((await low.metric(low.s.primaryMetricId)).inference.buy_now).toBeNull();
    const ok = await rig();
    await bulk(ok, 50, 10, 20);
    const inf = (await ok.metric(ok.s.primaryMetricId)).inference.buy_now;
    expect(inf).not.toBeNull();
    expect(inf.lift).toBeCloseTo(1, 10); // 0.4 vs 0.2
  });

  it("hides occurrence inference below 5 conversions in either arm", async () => {
    const lowControl = await rig();
    await bulk(lowControl, 100, 4, 30);
    expect((await lowControl.metric(lowControl.s.primaryMetricId)).inference.buy_now).toBeNull();
    const lowTreat = await rig();
    await bulk(lowTreat, 100, 30, 4);
    expect((await lowTreat.metric(lowTreat.s.primaryMetricId)).inference.buy_now).toBeNull();
    const enough = await rig();
    await bulk(enough, 100, 5, 5);
    expect((await enough.metric(enough.s.primaryMetricId)).inference.buy_now).not.toBeNull();
  });

  it("returns a chance_to_win that follows metric.direction (down metric: more events is worse)", async () => {
    const up = await rig();
    await bulk(up, 500, 50, 100);
    const upInf = (await up.metric(up.s.primaryMetricId)).inference.buy_now;
    expect(upInf.chance_to_win).toBeGreaterThan(0.99);

    const down = await rig();
    await bulk(down, 500, 50, 100, "refund_requested"); // guardrail metric has direction=down
    const downInf = (await down.metric(down.s.guardrailMetricId)).inference.buy_now;
    expect(downInf.lift).toBeCloseTo(upInf.lift, 10);
    expect(downInf.chance_to_win).toBeLessThan(0.01);
  });
});

describe("asynchronous computation and failures", () => {
  it("with computeDelayMs the payload stays null until the delay passes (poll protocol)", async () => {
    const r = await rig({ computeDelayMs: 5000 });
    await r.send([r.exposure("u1", "control", 1)]);
    expect(await r.refresh()).toBe(202);
    let results = await r.results();
    expect(results.refresh_requested_at).toBe(r.clock.now().toISOString());
    expect(results.as_of).toBeNull();
    expect(results.payload).toBeNull();
    r.clock.advance(4999);
    expect((await r.results()).as_of).toBeNull();
    r.clock.advance(1);
    results = await r.results();
    expect(results.as_of).toBe(r.clock.now().toISOString());
    expect(Date.parse(results.as_of)).toBeGreaterThanOrEqual(Date.parse(results.refresh_requested_at));
    expect(results.payload.metrics).toHaveLength(2);
  });

  it("a failed computation sets last_error_at and keeps the last good payload; the next refresh recovers", async () => {
    const r = await rig();
    await r.send([r.exposure("u1", "control", 1)]);
    r.clock.advance(1000);
    await r.refresh();
    const good = await r.results();
    expect(good.last_error_at).toBeNull();

    r.h.state.failNextComputation = true;
    r.clock.advance(1000);
    expect(await r.refresh()).toBe(202);
    const failed = await r.results();
    expect(failed.last_error_at).toBe(r.clock.now().toISOString());
    expect(Date.parse(failed.last_error_at)).toBeGreaterThan(Date.parse(failed.as_of));
    expect(failed.as_of).toBe(good.as_of);
    expect(failed.payload).toEqual(good.payload);
    expect(r.h.state.failNextComputation).toBe(false);

    r.clock.advance(1000);
    await r.refresh();
    const recovered = await r.results();
    expect(Date.parse(recovered.as_of)).toBeGreaterThan(Date.parse(recovered.last_error_at));
  });

  it("reverseResultsMetrics returns metrics in reverse attachment order so callers must map by metric_id", async () => {
    const r = await rig({ reverseResultsMetrics: true });
    await r.refresh();
    const payload = await r.payload();
    expect(payload.metrics.map((m: any) => m.metric_id)).toEqual([r.s.guardrailMetricId, r.s.primaryMetricId]);
  });
});
