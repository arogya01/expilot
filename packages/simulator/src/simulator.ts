import { Flagsmith } from "@flagsmith/nodejs";
import {
  ExpilotError,
  SimulationConfigSchema,
  SIMULATED_TRAIT_KEY,
  type SimulationConfig,
  type SimulationResult,
  type SimulationTarget,
  type TrafficSimulator,
} from "@expilot/contracts";
import { conversionProbability } from "./effects.js";
import { pickPersona } from "./personas.js";
import { mulberry32, streamSeed } from "./rng.js";

export interface SimulationProgress {
  completed: number;
  total: number;
}

export interface SimulatorOptions {
  /** Max identities in flight at once. Default 16. */
  concurrency?: number;
  onProgress?: (p: SimulationProgress) => void;
  /** Wall-clock source for durationMs only (never used for logic). Default Date.now. */
  now?: () => number;
  /** Per-request timeout for the SDK's identity calls, seconds. Default 10. */
  requestTimeoutSeconds?: number;
}

/** Input shape: zod defaults (identityPrefix, simulatedTraitKey, persona multiplier) may be omitted. */
export type SimulationConfigInput = Parameters<typeof SimulationConfigSchema.parse>[0];

interface IdentityOutcome {
  persona: string;
  variant: string | null;
  converted: string[];
}

/** Structural view of the SDK Flag fields we need (DefaultFlag lacks them). */
interface ExperimentFlagView {
  isDefault?: boolean;
  enabled?: boolean;
  variant?: string;
  experiment?: { inExperiment?: boolean };
}

/** Same condition the SDK uses to record `$flag_exposure`: enabled && inExperiment && variant defined. */
function exposedVariant(flag: ExperimentFlagView): string | null {
  if (flag.isDefault || !flag.enabled) return null;
  if (!flag.experiment?.inExperiment) return null;
  return flag.variant === undefined ? null : flag.variant;
}

/** Runs `worker` over 0..total-1 with at most `limit` in flight; stops scheduling on first error. */
async function boundedForEach(total: number, limit: number, worker: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const lane = async (): Promise<void> => {
    while (!failed) {
      const i = next++;
      if (i >= total) return;
      try {
        await worker(i);
      } catch (err) {
        if (!failed) {
          failed = true;
          failure = err;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, total)) }, lane));
  if (failed) throw failure;
}

export async function runSimulation(
  input: SimulationConfigInput,
  target: SimulationTarget,
  options: SimulatorOptions = {},
): Promise<SimulationResult> {
  const config: SimulationConfig = SimulationConfigSchema.parse(input);
  const now = options.now ?? Date.now;
  const started = now();
  const events = config.events ?? Object.keys(config.baselineRates);
  for (const ev of events) {
    if (config.baselineRates[ev] === undefined) throw new ExpilotError(`No baseline rate for event "${ev}"`);
    if (ev.startsWith("$")) throw new ExpilotError(`Event "${ev}" is reserved ("$" prefix)`);
  }

  const sdk = new Flagsmith({
    environmentKey: target.environmentKey,
    apiUrl: target.apiUrl,
    enableEvents: true,
    enableAnalytics: false,
    eventProcessorConfig: { eventsApiUrl: target.eventsApiUrl },
    requestTimeoutSeconds: options.requestTimeoutSeconds ?? 10,
    retries: 1,
  });

  const outcomes: IdentityOutcome[] = new Array<IdentityOutcome>(config.users);
  let completed = 0;
  let flushed = false;

  try {
    await boundedForEach(config.users, options.concurrency ?? 16, async (i) => {
      const rng = mulberry32(streamSeed(config.seed, i));
      const persona = pickPersona(config.personas, rng());
      // Draw every event up front so the stream consumed per identity is independent of exposure.
      const draws = events.map(() => rng());
      const identifier = `${config.identityPrefix}-${config.seed}-${i}`;
      const traits = { ...persona.traits, persona: persona.name, [SIMULATED_TRAIT_KEY]: true };

      const flag = await sdk.getExperimentFlag(config.experimentKey, identifier, traits);
      const variant = exposedVariant(flag as ExperimentFlagView);
      const converted: string[] = [];
      if (variant !== null) {
        events.forEach((ev, k) => {
          const p = conversionProbability(
            config.baselineRates[ev] as number,
            persona.baselineMultiplier,
            config.effects,
            variant,
            ev,
          );
          if ((draws[k] as number) < p) {
            sdk.trackEvent(ev, { identifier, traits: { [SIMULATED_TRAIT_KEY]: true } });
            converted.push(ev);
          }
        });
      }
      outcomes[i] = { persona: persona.name, variant, converted };
      completed += 1;
      options.onProgress?.({ completed, total: config.users });
    });
    await sdk.flushEvents();
    flushed = true;
  } finally {
    await sdk.close(5000).catch(() => undefined);
  }

  return aggregate(config, outcomes, flushed, now() - started);
}

function aggregate(
  config: SimulationConfig,
  outcomes: readonly IdentityOutcome[],
  flushed: boolean,
  durationMs: number,
): SimulationResult {
  const exposedByVariant: Record<string, number> = {};
  const conversions: Record<string, Record<string, number>> = {};
  const byPersona: Record<string, number> = {};
  let notExposed = 0;
  for (const o of outcomes) {
    byPersona[o.persona] = (byPersona[o.persona] ?? 0) + 1;
    if (o.variant === null) {
      notExposed += 1;
      continue;
    }
    exposedByVariant[o.variant] = (exposedByVariant[o.variant] ?? 0) + 1;
    const row = (conversions[o.variant] ??= {});
    for (const ev of o.converted) row[ev] = (row[ev] ?? 0) + 1;
  }
  return {
    experimentKey: config.experimentKey,
    seed: config.seed,
    identitiesRequested: config.users,
    exposedByVariant,
    notExposed,
    conversionsByVariantAndEvent: conversions,
    byPersona,
    flushed,
    simulated: true,
    durationMs,
  };
}

export function createTrafficSimulator(options: SimulatorOptions = {}): TrafficSimulator {
  return { run: (config, target) => runSimulation(config, target, options) };
}
