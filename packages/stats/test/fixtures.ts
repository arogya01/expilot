import { PreregBodySchema, type FlagsmithInference, type Guardrail, type NormalizedMetric, type NormalizedResults, type PreregBody } from "@expilot/contracts";
import { sampleSize } from "../src/index.js";

export const PRIMARY_EVENT = "checkout_completed";
export const GUARD_EVENT = "refund_requested";

export interface PreregOptions {
  weights?: number[];
  srmAlpha?: number;
  guardrails?: Array<{ event?: string; direction?: "up" | "down"; tolerance?: number }>;
  min?: number;
  max?: number;
  minDurationHours?: number;
  primaryDirection?: "up" | "down";
  winThreshold?: number;
}

export function makePrereg(o: PreregOptions = {}): PreregBody {
  const weights = o.weights ?? [50];
  const names = ["variant_a", "variant_b", "variant_c"];
  const guardrails: Guardrail[] = (o.guardrails ?? []).map((g, i) => ({
    metric: { name: `guard_${i}`, aggregation: "occurrence", direction: g.direction ?? "down", event: g.event ?? `${GUARD_EVENT}_${i}` },
    expectedDirection: (g.direction ?? "down") === "down" ? "not_increase" : "not_decrease",
    tolerance: g.tolerance ?? 0.1,
  }));
  return PreregBodySchema.parse({
    schemaVersion: 1,
    experimentKey: "checkout_cta_copy",
    hypothesis: "Clearer CTA copy raises checkout completion.",
    flagKey: "checkout_cta_copy",
    control: { key: "control", value: { type: "string", value: "Buy now" } },
    variations: weights.map((w, i) => ({ key: names[i], value: { type: "string", value: `Variant ${i}` }, weight: w })),
    primaryMetric: {
      metric: { name: "Checkout completed", aggregation: "occurrence", direction: o.primaryDirection ?? "up", event: PRIMARY_EVENT },
      expectedDirection: (o.primaryDirection ?? "up") === "up" ? "increase" : "decrease",
    },
    guardrails,
    baselineRate: 0.1,
    mde: 0.2,
    winThreshold: o.winThreshold ?? 0.95,
    sampleSize: sampleSize({ baselineRate: 0.1, mde: 0.2, treatmentArms: weights.length }),
    minIdentitiesPerArm: o.min ?? 100,
    maxIdentitiesPerArm: o.max ?? 1000,
    minDurationHours: o.minDurationHours ?? 0,
    stoppingRules: { ...(o.srmAlpha ? { srmAlpha: o.srmAlpha } : {}) },
    rolloutPercentage: 100,
  });
}

/** [identities, conversions] per arm key. */
export type Counts = Record<string, [number, number]>;

export function makeMetric(id: number, name: string, event: string, direction: "up" | "down", counts: Counts, fi: Record<string, FlagsmithInference | null> = {}): NormalizedMetric {
  return {
    metricId: id,
    metricName: name,
    event,
    aggregation: "occurrence",
    direction,
    arms: Object.entries(counts).map(([variantKey, [n, c]]) => ({
      variantKey,
      isControl: variantKey === "control",
      identities: n,
      sum: c,
      sumSquares: c,
      conversions: c,
      mean: n > 0 ? c / n : null,
    })),
    flagsmithInference: fi,
  };
}

export interface ResultsOptions {
  primary: Counts;
  primaryDirection?: "up" | "down";
  guardrails?: Array<{ event: string; name: string; direction?: "up" | "down"; counts: Counts }>;
  flagsmith?: Record<string, FlagsmithInference | null>;
  dataLabel?: "live" | "simulated";
  srmP?: number | null;
}

export function makeResults(o: ResultsOptions): NormalizedResults {
  const identitiesByArm = Object.fromEntries(Object.entries(o.primary).map(([k, [n]]) => [k, n]));
  return {
    experimentKey: "checkout_cta_copy",
    experimentId: 1,
    fetchedAt: "2026-11-20T12:00:00.000Z",
    asOf: "2026-11-20T11:59:00.000Z",
    refreshRequestedAt: null,
    lastErrorAt: null,
    isFinal: false,
    dataLabel: o.dataLabel ?? "live",
    identitiesByArm,
    totalIdentities: Object.values(identitiesByArm).reduce((s, n) => s + n, 0),
    flagsmithSrmPValue: o.srmP ?? null,
    metrics: [
      makeMetric(1, "Checkout completed", PRIMARY_EVENT, o.primaryDirection ?? "up", o.primary, o.flagsmith),
      ...(o.guardrails ?? []).map((g, i) => makeMetric(10 + i, g.name, g.event, g.direction ?? "down", g.counts)),
    ],
  };
}

export const NOW = new Date("2026-11-20T12:00:00.000Z");
export const STARTED_72H_AGO = "2026-11-17T12:00:00.000Z";
