import { Flag, Flagsmith } from "@flagsmith/nodejs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FlagsmithResultsSchema } from "@expilot/contracts";
import { startMockFlagsmith, type MockFlagsmithHandle } from "../src/index.js";
import { adminClient, identities, postEvents, seedExperiment, silentLogger, type Admin, type Seeded } from "./helpers.js";

let h: MockFlagsmithHandle;
let a: Admin;
const sdks: Flagsmith[] = [];

function makeSdk(overrides: { eventsApiUrl?: string } = {}): Flagsmith {
  const sdk = new Flagsmith({
    environmentKey: h.environmentKey,
    apiUrl: h.apiUrl,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: overrides.eventsApiUrl ?? h.eventsApiUrl, flushInterval: 0, requestTimeoutMs: 2000 },
    logger: silentLogger,
    retries: 0,
  });
  sdks.push(sdk);
  return sdk;
}

beforeEach(async () => {
  h = await startMockFlagsmith();
  a = adminClient(h);
});
afterEach(async () => {
  await Promise.all(sdks.splice(0).map((s) => s.close()));
  await h.close();
});

/** Run `fn` over `count` identities with bounded concurrency. */
async function forEachIdentity(count: number, fn: (id: string, i: number) => Promise<void>, prefix = "user"): Promise<void> {
  const concurrency = 25;
  for (let start = 0; start < count; start += concurrency) {
    await Promise.all(Array.from({ length: Math.min(concurrency, count - start) }, (_, k) => fn(`${prefix}-${start + k}`, start + k)));
  }
}

const exposuresOf = (feature: string) => h.state.events.filter((e) => e.event === "$flag_exposure" && e.featureName === feature);

describe("identities endpoint as the real SDK sees it", () => {
  it("emits variant and metadata.experiment while running, nothing before start", async () => {
    const s = await seedExperiment(h, { start: false });
    const before = await identities(h, "u1");
    const f0 = before.body.flags.find((f: any) => f.feature.name === s.featureName);
    expect(f0.metadata).toBeUndefined();
    expect(f0.variant).toBe("control"); // multivariate fall-through to the control value
    expect(f0.feature_state_value).toBe("Checkout");

    await a.post(a.env(`experiments/${s.experimentId}/start/`));
    const running = await identities(h, "u1");
    const f1 = running.body.flags.find((f: any) => f.feature.name === s.featureName);
    expect(f1.feature).toEqual({ id: s.featureId, name: s.featureName, type: "MULTIVARIATE" });
    expect(f1.metadata).toEqual({ experiment: { id: s.experimentId, name: s.featureName, in_experiment: true } });
    expect(["control", "buy_now"]).toContain(f1.variant);
    expect(f1.enabled).toBe(true);
    expect(typeof f1.feature_state_value).toBe("string");
  });

  it("is deterministic per identity and rejects bad keys / bodies", async () => {
    await seedExperiment(h);
    const one = await identities(h, "stable-user");
    const two = await identities(h, "stable-user");
    expect(two.body.flags).toEqual(one.body.flags);
    const noKey = await postEvents(h, [], "/api/v1/events", null);
    expect(noKey.status).toBe(403);
    const bad = await fetch(`${h.url}/api/v1/identities/`, { method: "POST", headers: { "x-environment-key": "wrong", "content-type": "application/json" }, body: "{}" });
    expect(bad.status).toBe(403);
    const noIdentifier = await fetch(`${h.url}/api/v1/identities/`, { method: "POST", headers: { "x-environment-key": h.environmentKey, "content-type": "application/json" }, body: JSON.stringify({ traits: [] }) });
    expect(noIdentifier.status).toBe(400);
    const serverKey = await fetch(`${h.url}/api/v1/identities/`, { method: "POST", headers: { "x-environment-key": h.serverKey, "content-type": "application/json" }, body: JSON.stringify({ identifier: "x" }) });
    expect(serverKey.status).toBe(200);
  });

  it("upserts traits, honours null removal and transient identities", async () => {
    await seedExperiment(h);
    const res = await identities(h, "t1", [{ trait_key: "simulated", trait_value: true }, { trait_key: "plan", trait_value: "pro" }]);
    expect(res.body.traits).toEqual([{ trait_key: "simulated", trait_value: true }, { trait_key: "plan", trait_value: "pro" }]);
    const removed = await identities(h, "t1", [{ trait_key: "plan", trait_value: null }]);
    expect(removed.body.traits).toEqual([{ trait_key: "simulated", trait_value: true }]);
    const transient = await fetch(`${h.url}/api/v1/identities/`, {
      method: "POST",
      headers: { "x-environment-key": h.environmentKey, "content-type": "application/json" },
      body: JSON.stringify({ identifier: "t2", traits: [{ trait_key: "k", trait_value: 1 }], transient: true }),
    });
    expect(transient.status).toBe(200);
    expect(h.state.identities.has("t2")).toBe(false);
  });

  it("serves environment flags without variant or experiment metadata", async () => {
    const s = await seedExperiment(h);
    const res = await fetch(`${h.url}/api/v1/flags/`, { headers: { "x-environment-key": h.environmentKey } });
    const flags = (await res.json()) as any[];
    expect(flags.find((f) => f.feature.name === s.featureName)).toMatchObject({ enabled: true, feature_state_value: "Checkout" });
    expect(flags[0].metadata).toBeUndefined();
  });
});

describe("variant assignment by weight", () => {
  it("splits a 100% rollout 50/50 between control and buy_now", async () => {
    const s = await seedExperiment(h, { weights: { buy_now: 50 } });
    const sdk = makeSdk();
    const counts: Record<string, number> = {};
    const N = 2000;
    await forEachIdentity(N, async (id) => {
      const flag = await sdk.getExperimentFlag(s.featureName, id);
      expect(flag).toBeInstanceOf(Flag);
      const variant = (flag as Flag).variant ?? "none";
      counts[variant] = (counts[variant] ?? 0) + 1;
    });
    expect(Object.keys(counts).sort()).toEqual(["buy_now", "control"]);
    // 5 sigma of Binomial(2000, 0.5) is ~112
    expect(Math.abs((counts["buy_now"] ?? 0) - N / 2)).toBeLessThan(112);
    expect(Math.abs((counts["control"] ?? 0) - N / 2)).toBeLessThan(112);
  });

  it("respects unequal weights across three arms (20% / 30% / control 50%)", async () => {
    const s = await seedExperiment(h, { weights: { buy_now: 20, one_click: 30 } });
    const counts: Record<string, number> = {};
    const N = 3000;
    await forEachIdentity(N, async (id) => {
      const r = await identities(h, id);
      const flag = r.body.flags.find((f: any) => f.feature.name === s.featureName);
      counts[flag.variant] = (counts[flag.variant] ?? 0) + 1;
    });
    expect(counts["buy_now"]! / N).toBeCloseTo(0.2, 1);
    expect(Math.abs(counts["buy_now"]! - 600)).toBeLessThan(5 * Math.sqrt(N * 0.2 * 0.8));
    expect(Math.abs(counts["one_click"]! - 900)).toBeLessThan(5 * Math.sqrt(N * 0.3 * 0.7));
    expect(Math.abs(counts["control"]! - 1500)).toBeLessThan(5 * Math.sqrt(N * 0.5 * 0.5));
  });

  it("applies weights INSIDE the rollout percentage (20% rollout, 50/50: 10% / 10% / 80% outside)", async () => {
    const s = await seedExperiment(h, { rolloutPercentage: 20, weights: { buy_now: 50 } });
    const N = 4000;
    let inExperiment = 0;
    let buyNow = 0;
    let controlInside = 0;
    let outside = 0;
    await forEachIdentity(N, async (id) => {
      const r = await identities(h, id);
      const flag = r.body.flags.find((f: any) => f.feature.name === s.featureName);
      if (flag.metadata.experiment.in_experiment) {
        inExperiment += 1;
        if (flag.variant === "buy_now") buyNow += 1;
        else controlInside += 1;
      } else {
        outside += 1;
        expect(flag.variant).toBe("control"); // outside the rollout: environment default is control
        expect(flag.feature_state_value).toBe("Checkout");
      }
    });
    expect(inExperiment + outside).toBe(N);
    expect(Math.abs(inExperiment - 800)).toBeLessThan(5 * Math.sqrt(N * 0.2 * 0.8));
    expect(Math.abs(buyNow - 400)).toBeLessThan(5 * Math.sqrt(inExperiment * 0.25));
    expect(buyNow + controlInside).toBe(inExperiment);
  });

  it("assigns independently of other experiments' identities (different feature -> different draw)", async () => {
    const one = await seedExperiment(h, { featureName: "feature_one" });
    const two = await seedExperiment(h, { featureName: "feature_two" });
    let agree = 0;
    const N = 400;
    await forEachIdentity(N, async (id) => {
      const r = await identities(h, id);
      const v1 = r.body.flags.find((f: any) => f.feature.name === one.featureName).variant;
      const v2 = r.body.flags.find((f: any) => f.feature.name === two.featureName).variant;
      if (v1 === v2) agree += 1;
    });
    // independent fair coins agree about half the time; perfect correlation would give N
    expect(agree).toBeGreaterThan(N * 0.35);
    expect(agree).toBeLessThan(N * 0.65);
  });
});

describe("exposure recording with the real SDK", () => {
  it("records $flag_exposure only while running (not before start, not while paused) and still serves variants while paused", async () => {
    const s = await seedExperiment(h, { start: false });
    const sdk = makeSdk();

    await sdk.getExperimentFlag(s.featureName, "pre-start");
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(0);

    await a.post(a.env(`experiments/${s.experimentId}/start/`));
    for (let i = 0; i < 20; i += 1) await sdk.getExperimentFlag(s.featureName, `run-${i}`);
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(20);

    await a.post(a.env(`experiments/${s.experimentId}/pause/`));
    const served = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const flag = (await sdk.getExperimentFlag(s.featureName, `paused-${i}`)) as Flag;
      served.add(flag.variant ?? "none");
    }
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(20); // no new exposures
    expect(served.has("buy_now")).toBe(true); // pause does not stop traffic

    await a.post(a.env(`experiments/${s.experimentId}/start/`));
    await sdk.getExperimentFlag(s.featureName, "resumed-0");
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(21);
  });

  it("stores exposures with the variant as value, the traits and experiment_id metadata", async () => {
    const s = await seedExperiment(h);
    const sdk = makeSdk();
    const flag = (await sdk.getExperimentFlag(s.featureName, "persona-1", { simulated: true, persona: "power_user" })) as Flag;
    await sdk.flushEvents();
    const [event] = exposuresOf(s.featureName);
    expect(event).toMatchObject({ identifier: "persona-1", value: flag.variant, featureName: s.featureName });
    expect(event!.metadata).toMatchObject({ experiment_id: s.experimentId });
    expect(event!.traits).toEqual({ simulated: true, persona: "power_user" });
    expect(flag.experiment).toMatchObject({ id: s.experimentId, inExperiment: true });
  });

  it("does not record exposures outside the rollout", async () => {
    const s = await seedExperiment(h, { rolloutPercentage: 0 });
    const sdk = makeSdk();
    for (let i = 0; i < 30; i += 1) await sdk.getExperimentFlag(s.featureName, `out-${i}`);
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(0);
  });

  it("silently loses events if the events URL is /api/v1/ (-> /api/v1/v1/events, 404): the preflight rationale", async () => {
    const s = await seedExperiment(h);
    const sdk = makeSdk({ eventsApiUrl: `${h.url}/api/v1/` });
    await sdk.getExperimentFlag(s.featureName, "lost-1");
    await sdk.flushEvents();
    expect(h.state.events).toHaveLength(0);
    const direct = await postEvents(h, [{ event: "x", timestamp: Date.now() }], "/api/v1/v1/events");
    expect(direct.status).toBe(404);
  });

  it("after complete(variant), every identity gets the winner and no experiment metadata", async () => {
    const s = await seedExperiment(h);
    await a.post(a.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "variant", rollout_variant: s.buyNowId });
    const sdk = makeSdk();
    for (let i = 0; i < 40; i += 1) {
      const flag = (await sdk.getExperimentFlag(s.featureName, `post-${i}`)) as Flag;
      expect(flag.variant).toBe("buy_now");
      expect(flag.value).toBe("Buy now");
      expect(flag.enabled).toBe(true);
      expect(flag.experiment).toBeUndefined();
    }
    await sdk.flushEvents();
    expect(exposuresOf(s.featureName)).toHaveLength(0);
  });

  it("complete(control) serves control; complete(disable) disables the flag", async () => {
    const s = await seedExperiment(h);
    await a.post(a.env(`experiments/${s.experimentId}/complete/`), { rollout_decision: "control" });
    const sdk = makeSdk();
    const control = (await sdk.getExperimentFlag(s.featureName, "c1")) as Flag;
    expect(control.variant).toBe("control");
    expect(control.value).toBe("Checkout");
    expect(control.enabled).toBe(true);

    const t = await seedExperiment(h, { featureName: "other_flag" });
    await a.post(a.env(`experiments/${t.experimentId}/complete/`), { rollout_decision: "disable" });
    const disabled = (await sdk.getExperimentFlag("other_flag", "c1")) as Flag;
    expect(disabled.enabled).toBe(false);
  });
});

describe("events ingestion validation (contract 8.3)", () => {
  const ts = () => Date.now();

  it("accepts both /api/v1/events and the trailing-slash form", async () => {
    const one = await postEvents(h, [{ event: "e1", identifier: "u", timestamp: ts() }]);
    expect(one).toMatchObject({ status: 202, body: { accepted: 1, rejected: [] } });
    const two = await postEvents(h, [{ event: "e2", identifier: "u", timestamp: ts() }], "/api/v1/events/");
    expect(two.status).toBe(202);
    expect(h.state.events.map((e) => e.event)).toEqual(["e1", "e2"]);
  });

  it("rejects bad events individually and returns 202 if at least one is accepted", async () => {
    const res = await postEvents(h, [
      { event: "good", identifier: "u", value: "1", timestamp: ts() },
      { event: "$custom", identifier: "u", timestamp: ts() },
      { event: "   ", timestamp: ts() },
      { event: "$flag_exposure", identifier: "u", timestamp: ts() }, // no feature_name
      { event: "x", timestamp: 1.5 },
      { event: "x", timestamp: "now" },
      { event: "old", timestamp: ts() - 11 * 86_400_000 },
      { event: "future", timestamp: ts() + 2 * 86_400_000 },
      { event: "ancient", timestamp: Date.UTC(2019, 11, 31) },
      { event: "e".repeat(257), timestamp: ts() },
      { event: "big", timestamp: ts(), metadata: { blob: "x".repeat(9000) } },
      "not an object",
    ]);
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(1);
    expect(res.body.rejected.map((r: any) => r.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(h.state.events.map((e) => e.event)).toEqual(["good"]);
  });

  it("accepts $flag_exposure with a feature_name", async () => {
    const res = await postEvents(h, [{ event: "$flag_exposure", feature_name: "f", identifier: "u", value: "control", timestamp: ts() }]);
    expect(res.status).toBe(202);
  });

  it("400 when nothing is accepted or the batch is empty/missing", async () => {
    const none = await postEvents(h, [{ event: "$nope", timestamp: ts() }]);
    expect(none.status).toBe(400);
    expect(none.body.accepted).toBe(0);
    expect(none.body.rejected).toHaveLength(1);
    const empty = await postEvents(h, []);
    expect(empty).toMatchObject({ status: 400, body: { accepted: 0, rejected: [], error: "events must be non-empty" } });
    const missing = await fetch(`${h.url}/api/v1/events`, { method: "POST", headers: { "x-environment-key": h.environmentKey, "content-type": "application/json" }, body: "{}" });
    expect(missing.status).toBe(400);
  });

  it("413 beyond 2 MiB, plain text", async () => {
    const huge = Array.from({ length: 20 }, () => ({ event: "e", timestamp: ts(), value: "x".repeat(120_000) }));
    const res = await postEvents(h, huge);
    expect(res.status).toBe(413);
    expect(res.text).toBe("Failed to buffer the request body: length limit exceeded");
  });

  it("can skip timestamp validation for virtual-clock tests", async () => {
    const lax = await startMockFlagsmith({ validateEventTimestamps: false });
    try {
      const res = await postEvents(lax, [{ event: "e", timestamp: 1 }]);
      expect(res.status).toBe(202);
    } finally {
      await lax.close();
    }
  });
});

describe("results reflect the events actually received (real SDK end to end)", () => {
  it("computes per-arm n and conversions from SDK traffic and gives Flagsmith-style inference", async () => {
    const s: Seeded = await seedExperiment(h, { weights: { buy_now: 50 } });
    const sdk = makeSdk();
    const N = 800;
    const expected: Record<string, { n: number; converted: number }> = { control: { n: 0, converted: 0 }, buy_now: { n: 0, converted: 0 } };
    await forEachIdentity(N, async (id, i) => {
      const flag = (await sdk.getExperimentFlag(s.featureName, id, { simulated: true })) as Flag;
      const variant = flag.variant ?? "none";
      const arm = expected[variant]!;
      arm.n += 1;
      // deterministic conversion: control converts ~10% of identities, buy_now ~30%
      const converts = variant === "buy_now" ? i % 10 < 3 : i % 10 < 1;
      if (converts) {
        arm.converted += 1;
        sdk.trackEvent("checkout_completed", { identifier: id, value: 49.9 });
      }
    });
    await sdk.flushEvents();

    const refresh = await a.post(a.env(`experiments/${s.experimentId}/results/refresh/`));
    expect(refresh.status).toBe(202);
    const body = (await a.get(a.env(`experiments/${s.experimentId}/results/`))).body;
    const parsed = FlagsmithResultsSchema.parse(body);
    const results = parsed.results!;
    expect(results.as_of).not.toBeNull();
    expect(results.refresh_requested_at).not.toBeNull();
    expect(results.is_final).toBe(false);
    expect(results.payload!.srm_p_value).toBeNull();

    const primary = results.payload!.metrics.find((m) => m.metric_id === s.primaryMetricId)!;
    expect(primary.variants["control"]!.n).toBe(expected["control"]!.n);
    expect(primary.variants["buy_now"]!.n).toBe(expected["buy_now"]!.n);
    expect(primary.variants["control"]!.sum).toBe(expected["control"]!.converted);
    expect(primary.variants["buy_now"]!.sum).toBe(expected["buy_now"]!.converted);
    expect(primary.variants["buy_now"]!.sum_squares).toBe(expected["buy_now"]!.converted);
    expect(primary.variants["control"]!.n + primary.variants["buy_now"]!.n).toBe(N);

    const inf = primary.inference!["buy_now"]!;
    expect(inf).not.toBeNull();
    expect(inf.lift).toBeGreaterThan(1);
    expect(inf.chance_to_win).toBeGreaterThan(0.99);
    expect(inf.ci_low).toBeLessThan(inf.lift);
    expect(inf.ci_high).toBeGreaterThan(inf.lift);

    const guardrail = results.payload!.metrics.find((m) => m.metric_id === s.guardrailMetricId)!;
    expect(guardrail.variants["control"]!.sum).toBe(0);
    expect(guardrail.inference!["buy_now"]).toBeNull(); // below the 5-conversion floor (and control mean is 0)
    expect(results.payload!.exposures_timeseries!.points.length).toBeGreaterThan(0);
    const exposed = results.payload!.exposures_timeseries!.points.reduce(
      (acc, p) => acc + Object.values(p.new_identities).reduce((x, y) => x + y, 0),
      0,
    );
    expect(exposed).toBe(N);
  });

  it("hides inference below the floors even with traffic (30 identities)", async () => {
    const s = await seedExperiment(h);
    const sdk = makeSdk();
    await forEachIdentity(30, async (id) => {
      await sdk.getExperimentFlag(s.featureName, id);
      sdk.trackEvent("checkout_completed", { identifier: id });
    });
    await sdk.flushEvents();
    await a.post(a.env(`experiments/${s.experimentId}/results/refresh/`));
    const payload = (await a.get(a.env(`experiments/${s.experimentId}/results/`))).body.results.payload;
    const primary = payload.metrics.find((m: any) => m.metric_id === s.primaryMetricId);
    expect(primary.inference.buy_now).toBeNull();
    expect(primary.variants.control.n + primary.variants.buy_now.n).toBe(30);
  });
});
