import {
  ContractError,
  MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE,
  MIN_IDENTITIES_PER_ARM_FOR_INFERENCE,
  type ArmPosterior,
  type ComputeReportInput,
  type GuardrailReport,
  type InferenceVisibility,
  type NormalizedMetric,
  type OccurrenceMetricDef,
  type PreregBody,
  type PrimaryReport,
  type SampleProgress,
  type StatsReport,
} from "@expilot/contracts";
import { betaPosterior, type BetaParams } from "./beta.js";
import { expectedLoss, probBeatsControl, probBest, probHarm, relativeChange } from "./compare.js";
import { crossCheck } from "./crosscheck.js";
import { probBestMonteCarlo } from "./montecarlo.js";
import { computeSrm } from "./srm.js";

const HOURS_MS = 3_600_000;

function armKeys(prereg: PreregBody): string[] {
  return ["control", ...prereg.variations.map((v) => v.key)];
}

function findMetric(results: ComputeReportInput["results"], def: OccurrenceMetricDef): NormalizedMetric | undefined {
  return results.metrics.find((m) => m.event === def.event);
}

/** Arms in prereg order. A metric Flagsmith did not return (or an arm it omitted) counts as zero conversions. */
function buildArms(prereg: PreregBody, metric: NormalizedMetric | undefined, identitiesByArm: Readonly<Record<string, number>>): ArmPosterior[] {
  return armKeys(prereg).map((key) => {
    const raw = metric?.arms.find((a) => a.variantKey === key);
    const identities = raw?.identities ?? identitiesByArm[key] ?? 0;
    const conversions = raw ? raw.conversions : 0;
    if (conversions === null) throw new ContractError(`metric "${metric?.metricName}" arm "${key}" has no conversion count; v1 supports occurrence metrics only`);
    if (conversions > identities) {
      throw new ContractError(`metric "${metric?.metricName}" arm "${key}" reports ${conversions} conversions for ${identities} identities`);
    }
    return {
      variantKey: key,
      isControl: key === "control",
      identities,
      conversions,
      rate: identities > 0 ? conversions / identities : null,
      posterior: betaPosterior(identities, conversions),
      pBest: null,
    };
  });
}

export function inferenceVisibility(arms: readonly ArmPosterior[]): InferenceVisibility {
  for (const a of arms) {
    if (a.identities < MIN_IDENTITIES_PER_ARM_FOR_INFERENCE) {
      return { visible: false, hiddenReason: `${a.variantKey} has ${a.identities} identities (< ${MIN_IDENTITIES_PER_ARM_FOR_INFERENCE})` };
    }
  }
  for (const a of arms) {
    if (a.conversions < MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE) {
      return { visible: false, hiddenReason: `${a.variantKey} has ${a.conversions} conversions (< ${MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE})` };
    }
  }
  return { visible: true, hiddenReason: null };
}

/**
 * Guardrails apply ONLY the identities floor. The 5-conversion floor is a Flagsmith display rule; our Beta posterior is valid
 * at any count, and the cases where harm is largest (an "up" guardrail collapsing to 0-4 events, a "down" error metric
 * jumping from 0-4 events to dozens) are exactly the ones that floor would hide.
 */
export function guardrailVisibility(arms: readonly ArmPosterior[]): InferenceVisibility {
  for (const a of arms) {
    if (a.identities < MIN_IDENTITIES_PER_ARM_FOR_INFERENCE) {
      return { visible: false, hiddenReason: `${a.variantKey} has ${a.identities} identities (< ${MIN_IDENTITIES_PER_ARM_FOR_INFERENCE})` };
    }
  }
  return { visible: true, hiddenReason: null };
}

function params(a: ArmPosterior): BetaParams {
  return { alpha: a.posterior.alpha, beta: a.posterior.beta };
}

function split(arms: readonly ArmPosterior[]): { control: ArmPosterior; treatments: ArmPosterior[] } {
  const control = arms.find((a) => a.isControl);
  if (!control) throw new ContractError("arms are missing the control arm");
  return { control, treatments: arms.filter((a) => !a.isControl) };
}

function pBestAll(arms: readonly ArmPosterior[], direction: "up" | "down", seed: number): number[] {
  const ps = arms.map(params);
  const exact = probBest(ps, direction);
  return exact.every(Number.isFinite) ? exact : probBestMonteCarlo(ps, direction, seed);
}

function buildPrimary(prereg: PreregBody, input: ComputeReportInput, seed: number): PrimaryReport {
  const def = prereg.primaryMetric.metric;
  const metric = findMetric(input.results, def);
  const arms = buildArms(prereg, metric, input.results.identitiesByArm);
  const inference = inferenceVisibility(arms);
  const base = { metricName: def.name, event: def.event, direction: def.direction, inference };
  if (!inference.visible) return { ...base, arms, comparisons: [] };
  const best = pBestAll(arms, def.direction, seed);
  const withBest = arms.map((a, i) => ({ ...a, pBest: best[i] ?? null }));
  const { control, treatments } = split(withBest);
  const comparisons = treatments.map((t) => ({
    variantKey: t.variantKey,
    pBeatsControl: probBeatsControl(params(t), params(control), def.direction),
    relativeLift: relativeChange(params(t), params(control)),
    expectedLoss: expectedLoss(params(t), params(control), def.direction),
  }));
  return { ...base, arms: withBest, comparisons };
}

function buildGuardrails(prereg: PreregBody, input: ComputeReportInput): GuardrailReport[] {
  const threshold = prereg.stoppingRules.guardrailHarmThreshold;
  return prereg.guardrails.map((g) => {
    const metric = findMetric(input.results, g.metric);
    const arms = buildArms(prereg, metric, input.results.identitiesByArm);
    const inference = guardrailVisibility(arms);
    const base = { metricName: g.metric.name, event: g.metric.event, direction: g.metric.direction, tolerance: g.tolerance, arms, inference };
    if (!inference.visible) return { ...base, comparisons: [], breached: false };
    const { control, treatments } = split(arms);
    const comparisons = treatments.map((t) => {
      const pHarm = probHarm(params(t), params(control), g.metric.direction, g.tolerance);
      return { variantKey: t.variantKey, pHarm, relativeChange: relativeChange(params(t), params(control)), breached: pHarm >= threshold };
    });
    return { ...base, comparisons, breached: comparisons.some((c) => c.breached) };
  });
}

/** Elapsed run time is measured at the data's `as_of`, not at "now": a stale payload must not satisfy the minimum duration. */
function dataTime(now: Date, asOf: string | null): Date {
  const t = asOf === null ? Number.NaN : Date.parse(asOf);
  return Number.isNaN(t) ? now : new Date(Math.min(t, now.getTime()));
}

function buildSample(prereg: PreregBody, primary: PrimaryReport, startedAt: string | null, now: Date): SampleProgress {
  const min = prereg.minIdentitiesPerArm;
  const max = prereg.maxIdentitiesPerArm;
  const startMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
  const elapsedHours = Number.isNaN(startMs) ? null : Math.max(0, (now.getTime() - startMs) / HOURS_MS);
  const arms = primary.arms.map((a) => ({
    variantKey: a.variantKey,
    identities: a.identities,
    conversions: a.conversions,
    fractionOfMin: Math.min(1, a.identities / min),
  }));
  return {
    minIdentitiesPerArm: min,
    maxIdentitiesPerArm: max,
    minDurationHours: prereg.minDurationHours,
    elapsedHours,
    arms,
    minSampleReached: primary.arms.every((a) => a.identities >= min),
    minDurationReached: prereg.minDurationHours === 0 || (elapsedHours !== null && elapsedHours >= prereg.minDurationHours),
    maxSampleReached: primary.arms.every((a) => a.identities >= max),
    progress: Math.min(...arms.map((a) => a.fractionOfMin)),
  };
}

/** Pure, deterministic for a given input and seed. Flagsmith's own numbers appear only in `crossCheck`. */
export function computeReport(input: ComputeReportInput): StatsReport {
  const { prereg, results } = input;
  const seed = input.seed ?? 1;
  const primary = buildPrimary(prereg, input, seed);
  const primaryMetric = findMetric(results, prereg.primaryMetric.metric);
  return {
    experimentKey: results.experimentKey,
    computedAt: input.now.toISOString(),
    asOf: results.asOf,
    dataLabel: results.dataLabel,
    method: "beta-binomial",
    seed,
    primary,
    guardrails: buildGuardrails(prereg, input),
    srm: computeSrm(prereg, results.identitiesByArm),
    sample: buildSample(prereg, primary, input.startedAt, dataTime(input.now, results.asOf)),
    crossCheck: crossCheck(primary, primaryMetric, results.flagsmithSrmPValue),
  };
}
