import { afterEach, describe, expect, it } from "vitest";
import { SIMULATED_TRAIT_KEY, EXPOSURE_EVENT_NAME, type SimulationConfig } from "@expilot/contracts";
import { createTrafficSimulator, defaultPersonas, runSimulation, type SimulationConfigInput } from "../src/index.js";
import { startFake, type FakeFlagsmith } from "./fake-flagsmith.js";

const FEATURE = "checkout_cta_copy";
let fake: FakeFlagsmith | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

function config(over: Partial<SimulationConfigInput> = {}): SimulationConfigInput {
  return {
    experimentKey: FEATURE,
    users: 300,
    seed: 7,
    baselineRates: { purchase: 0.2, refund_requested: 0.05 },
    effects: [{ variation: "buy_now", event: "purchase", relativeLift: 0.5 }],
    personas: defaultPersonas(),
    ...over,
  } as SimulationConfigInput;
}

const strip = <T extends { durationMs: number }>(r: T): Omit<T, "durationMs"> => {
  const { durationMs: _d, ...rest } = r;
  return rest;
};

describe("runSimulation against a protocol-faithful fake", () => {
  it("exposes every identity, counts match what the server received, and everything is labelled simulated", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 } });
    const r = await runSimulation(config(), fake.target);

    expect(r.simulated).toBe(true);
    expect(r.flushed).toBe(true);
    expect(r.identitiesRequested).toBe(300);
    expect(r.notExposed).toBe(0);
    const exposedTotal = Object.values(r.exposedByVariant).reduce((a, b) => a + b, 0);
    expect(exposedTotal).toBe(300);
    expect(Object.values(r.byPersona).reduce((a, b) => a + b, 0)).toBe(300);
    expect(Object.keys(r.byPersona).sort()).toEqual(["Careful buyer", "Mobile in a hurry", "Skimming shopper"]);

    // Server-side view: exposures emitted by the SDK itself.
    const exposures = fake.events.filter((e) => e.event === EXPOSURE_EVENT_NAME);
    expect(exposures).toHaveLength(300);
    const serverExposed: Record<string, number> = {};
    for (const e of exposures) {
      const v = fake.variantOf(e.identifier as string);
      serverExposed[v] = (serverExposed[v] ?? 0) + 1;
      expect(e.value).toBe(v);
    }
    expect(serverExposed).toEqual(r.exposedByVariant);

    // Server-side conversions, attributed via the identifier's variant, equal client-side counts.
    const serverConv: Record<string, Record<string, number>> = {};
    for (const e of fake.events.filter((x) => x.event !== EXPOSURE_EVENT_NAME)) {
      const v = fake.variantOf(e.identifier as string);
      const row = (serverConv[v] ??= {});
      row[e.event] = (row[e.event] ?? 0) + 1;
    }
    expect(serverConv).toEqual(r.conversionsByVariantAndEvent);

    // Every identity sent simulated=true and a persona trait; conversion events carry simulated too.
    expect(fake.identityRequests).toHaveLength(300);
    for (const req of fake.identityRequests) {
      expect(req.traits[SIMULATED_TRAIT_KEY]).toBe(true);
      expect(typeof req.traits.persona).toBe("string");
      expect(typeof req.traits.device).toBe("string");
    }
    for (const e of fake.events.filter((x) => x.event !== EXPOSURE_EVENT_NAME)) {
      expect(e.traits?.[SIMULATED_TRAIT_KEY]).toBe(true);
    }
    // SDK headers: environment key on the events call.
    expect(fake.eventHeaders[0]?.["x-environment-key"]).toBe("fake-env-key");
  });

  it("is deterministic for a seed and different across seeds", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 } });
    const a = strip(await runSimulation(config({ users: 150 }), fake.target));
    const b = strip(await runSimulation(config({ users: 150 }), fake.target, { concurrency: 1 }));
    expect(b).toEqual(a);
    const c = strip(await runSimulation(config({ users: 150, seed: 8 }), fake.target));
    expect(c.conversionsByVariantAndEvent).not.toEqual(a.conversionsByVariantAndEvent);
  });

  it("realises the configured true effect (+50% on purchase for buy_now, none on refunds)", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 } });
    const r = await runSimulation(config({ users: 6000, seed: 11 }), fake.target, { concurrency: 32 });
    const rate = (v: string, ev: string): number =>
      (r.conversionsByVariantAndEvent[v]?.[ev] ?? 0) / (r.exposedByVariant[v] ?? 1);
    // Expected 0.20 control, 0.30 treatment; n~3000/arm gives SE ~0.008.
    expect(rate("control", "purchase")).toBeGreaterThan(0.17);
    expect(rate("control", "purchase")).toBeLessThan(0.23);
    expect(rate("buy_now", "purchase")).toBeGreaterThan(0.27);
    expect(rate("buy_now", "purchase")).toBeLessThan(0.33);
    expect(Math.abs(rate("buy_now", "refund_requested") - rate("control", "refund_requested"))).toBeLessThan(0.02);
  }, 60_000);

  it("reports progress monotonically and respects the concurrency bound", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 }, latencyMs: 15 });
    const seen: number[] = [];
    const sim = createTrafficSimulator({ concurrency: 4, onProgress: (p) => seen.push(p.completed) });
    await sim.run(config({ users: 40 }) as SimulationConfig, fake.target);
    expect(seen).toHaveLength(40);
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
    expect(seen.at(-1)).toBe(40);
    expect(fake.maxInFlightIdentities).toBeLessThanOrEqual(4);
    expect(fake.maxInFlightIdentities).toBeGreaterThan(1);
  });

  it("counts identities as not exposed when the experiment is not running", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 }, running: false });
    const r = await runSimulation(config({ users: 30 }), fake.target);
    expect(r.notExposed).toBe(30);
    expect(r.exposedByVariant).toEqual({});
    expect(r.conversionsByVariantAndEvent).toEqual({});
    expect(fake.events.filter((e) => e.event === EXPOSURE_EVENT_NAME)).toHaveLength(0);
  });

  it("only tracks the configured events subset", async () => {
    fake = await startFake({ featureName: FEATURE, weights: { control: 50, buy_now: 50 } });
    await runSimulation(config({ users: 100, events: ["purchase"] }), fake.target);
    const names = new Set(fake.events.map((e) => e.event));
    expect(names.has("refund_requested")).toBe(false);
    expect(names.has("purchase")).toBe(true);
  });

  it("rejects invalid configs before touching the network", async () => {
    const target = { apiUrl: "http://127.0.0.1:1/api/v1/", eventsApiUrl: "http://127.0.0.1:1/api/", environmentKey: "k" };
    await expect(runSimulation(config({ events: ["nope"] }), target)).rejects.toThrow(/baseline rate/);
    await expect(runSimulation(config({ baselineRates: { $x: 0.1 }, events: ["$x"] }), target)).rejects.toThrow(/reserved/);
    await expect(runSimulation(config({ users: 0 }), target)).rejects.toThrow();
  });

  it("surfaces an unreachable Flagsmith instead of silently reporting zero exposures", async () => {
    const dead = await startFake({ featureName: FEATURE, weights: { control: 100 } });
    const target = dead.target;
    await dead.close();
    await expect(runSimulation(config({ users: 3 }), target, { requestTimeoutSeconds: 2 })).rejects.toThrow();
  }, 30_000);
});
