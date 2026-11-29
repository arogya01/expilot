import { z } from "zod";
import { SIMULATED_TRAIT_KEY } from "./constants.js";

/**
 * Demo traffic through the REAL @flagsmith/nodejs SDK (getExperimentFlag -> trackEvent -> flushEvents).
 * Every simulated identity gets trait simulated=true (SIMULATED_TRAIT_KEY); readouts are labelled 'simulated'.
 *
 * CLI `--effect <spec>` grammar (parsed by apps/cli into `effects`):
 *   spec    := item ("," item)*
 *   item    := variation [ "@" event ] ":" signedPercent       e.g. "buy_now:+12%"  "buy_now@refund_requested:+30%"
 * Without "@event" the effect applies to the primary metric's event.
 */

export const PersonaSchema = z.strictObject({
  name: z.string().min(1),
  /** Relative size; normalised across personas. */
  share: z.number().gt(0),
  /** Extra traits set on the identity (simulated=true is always added). */
  traits: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  /** Multiplies every baseline conversion rate for this persona (e.g. mobile 0.8, returning 1.4). */
  baselineMultiplier: z.number().gt(0).default(1),
});
export type Persona = z.infer<typeof PersonaSchema>;

export const EffectSchema = z.strictObject({
  variation: z.string(),
  /** Metric event the effect applies to (primary or guardrail event). */
  event: z.string(),
  /** TRUE relative lift applied to the baseline rate for identities in this variation, e.g. 0.12 = +12%. */
  relativeLift: z.number().gt(-1),
});
export type Effect = z.infer<typeof EffectSchema>;

export const SimulationConfigSchema = z.strictObject({
  experimentKey: z.string(),
  users: z.number().int().positive(),
  /** Deterministic PRNG seed: same seed + config => same identities, same conversions. */
  seed: z.number().int(),
  /** event -> baseline conversion probability under control for an average persona. */
  baselineRates: z.record(z.string(), z.number().gt(0).lt(1)),
  effects: z.array(EffectSchema),
  personas: z.array(PersonaSchema).min(1),
  /** Prefix for identifiers: `${prefix}-${seed}-${i}`. */
  identityPrefix: z.string().default("sim"),
  /** Metric events to track per identity after exposure, in order. Default: every key of baselineRates. */
  events: z.array(z.string()).optional(),
  /** Trait key marking simulated identities. Always SIMULATED_TRAIT_KEY. */
  simulatedTraitKey: z.literal(SIMULATED_TRAIT_KEY).default(SIMULATED_TRAIT_KEY),
});
export type SimulationConfig = z.infer<typeof SimulationConfigSchema>;

export const SimulationResultSchema = z.strictObject({
  experimentKey: z.string(),
  seed: z.number().int(),
  identitiesRequested: z.number().int(),
  /** getExperimentFlag calls that returned an in-experiment variant (exposures recorded by the SDK). */
  exposedByVariant: z.record(z.string(), z.number().int()),
  /** identities for whom no exposure was recorded (not in experiment / rollout excluded them). */
  notExposed: z.number().int(),
  conversionsByVariantAndEvent: z.record(z.string(), z.record(z.string(), z.number().int())),
  byPersona: z.record(z.string(), z.number().int()),
  /**
   * `flushEvents()` RESOLVED. That is NOT delivery: the SDK also resolves after dropping a batch (404 on a wrong events URL,
   * 401/403 on a bad key). Read `delivery` for what the server actually stored.
   */
  flushed: z.boolean(),
  /**
   * Server-side delivery check from the warehouse connection's `total_events_received` (before vs after the run).
   * `verified` is null when the server does not report a count.
   */
  delivery: z
    .strictObject({
      verified: z.boolean().nullable(),
      eventsBefore: z.number().int().nullable(),
      eventsAfter: z.number().int().nullable(),
      expectedAtLeast: z.number().int().nonnegative(),
    })
    .optional(),
  /** Always true. */
  simulated: z.literal(true),
  durationMs: z.number().nonnegative(),
});
export type SimulationResult = z.infer<typeof SimulationResultSchema>;

/** Where the SDK points. Defaults to the mock or live Flagsmith from config. */
export interface SimulationTarget {
  /** e.g. http://localhost:PORT/api/v1/ */
  apiUrl: string;
  /** SDK events URL option (eventProcessorConfig.eventsApiUrl), e.g. http://localhost:PORT/api/ */
  eventsApiUrl: string;
  /** Environment key sent as X-Environment-Key (client key is fine for remote evaluation). */
  environmentKey: string;
}

export interface TrafficSimulator {
  run(config: SimulationConfig, target: SimulationTarget): Promise<SimulationResult>;
}
