import {
  MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE,
  MIN_IDENTITIES_PER_ARM_FOR_INFERENCE,
  type FlagsmithInference,
  type FlagsmithVariantCounts,
  type MetricAggregation,
  type MetricDirection,
} from "@expilot/contracts";

/**
 * Flagsmith's own statistics (contract 7.1): a delta-method normal approximation, per treatment vs control.
 * This is deliberately NOT Beta-Binomial: the mock must reproduce what Flagsmith would answer so that
 * ExPilot's independent engine can be cross-checked against it.
 */

const Z_95 = 1.959963984540054;

/** Standard normal CDF (West 2005, double precision). */
export function normalCdf(x: number): number {
  const abs = Math.abs(x);
  if (abs > 37) return x > 0 ? 1 : 0;
  const exponential = Math.exp((-abs * abs) / 2);
  let tail: number;
  if (abs < 7.07106781186547) {
    let build = 3.52624965998911e-2 * abs + 0.700383064443688;
    build = build * abs + 6.37396220353165;
    build = build * abs + 33.912866078383;
    build = build * abs + 112.079291497871;
    build = build * abs + 221.213596169931;
    build = build * abs + 220.206867912376;
    tail = exponential * build;
    build = 8.83883476483184e-2 * abs + 1.75566716318264;
    build = build * abs + 16.064177579207;
    build = build * abs + 86.7807322029461;
    build = build * abs + 296.564248779674;
    build = build * abs + 637.333633378831;
    build = build * abs + 793.826512519948;
    build = build * abs + 440.413735824752;
    tail = tail / build;
  } else {
    let build = abs + 0.65;
    build = abs + 4 / build;
    build = abs + 3 / build;
    build = abs + 2 / build;
    build = abs + 1 / build;
    tail = exponential / build / 2.506628274631;
  }
  return x > 0 ? 1 - tail : tail;
}

function meanAndVariance(arm: FlagsmithVariantCounts): { mean: number; variance: number } {
  const mean = arm.sum / arm.n;
  const variance = arm.n > 1 ? Math.max(0, (arm.sum_squares - (arm.sum * arm.sum) / arm.n) / (arm.n - 1)) : 0;
  return { mean, variance };
}

/** Returns null below the inference floors (contract 7.1), otherwise the direction-adjusted inference. */
export function flagsmithInference(
  control: FlagsmithVariantCounts | undefined,
  treatment: FlagsmithVariantCounts,
  aggregation: MetricAggregation,
  direction: MetricDirection,
): FlagsmithInference | null {
  if (!control) return null;
  if (control.n < MIN_IDENTITIES_PER_ARM_FOR_INFERENCE || treatment.n < MIN_IDENTITIES_PER_ARM_FOR_INFERENCE) return null;
  if (control.n < 2 || treatment.n < 2) return null;
  if (
    aggregation === "occurrence" &&
    (control.sum < MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE || treatment.sum < MIN_CONVERSIONS_PER_ARM_FOR_INFERENCE)
  ) {
    return null;
  }
  const c = meanAndVariance(control);
  const t = meanAndVariance(treatment);
  if (!(c.mean > 0)) return null;

  const lift = (t.mean - c.mean) / c.mean;
  const liftVariance = t.variance / (treatment.n * c.mean ** 2) + (t.mean ** 2 * c.variance) / (control.n * c.mean ** 4);
  const se = Math.sqrt(liftVariance);

  let chance: number;
  let ciLow: number;
  let ciHigh: number;
  if (se === 0) {
    ciLow = lift;
    ciHigh = lift;
    chance = lift > 0 ? 1 : lift < 0 ? 0 : 0.5;
  } else {
    ciLow = lift - Z_95 * se;
    ciHigh = lift + Z_95 * se;
    chance = normalCdf(lift / se);
  }
  if (direction === "down") chance = 1 - chance;
  return { lift, ci_low: ciLow, ci_high: ciHigh, chance_to_win: chance };
}
