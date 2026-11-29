import type { SampleSizeInput, SampleSizePlan } from "@expilot/contracts";
import { normalQuantile } from "./special.js";

/**
 * Per-arm sample size for a two-sided two-proportion z-test (unpooled alternative variance, pooled null variance):
 *
 *   p1 = baseline, p2 = baseline * (1 + mde) for an "up" primary and baseline * (1 - mde) for a "down" primary, pbar = (p1 + p2) / 2
 *   n  = ( z_{1-alpha/2} * sqrt(2 pbar (1-pbar)) + z_{power} * sqrt(p1(1-p1) + p2(1-p2)) )^2 / (p2 - p1)^2
 *
 * With two or more treatments each is compared with control, so alpha is Bonferroni-split (alpha / treatmentArms); the
 * returned plan.alpha is the per-comparison alpha actually used.
 * perArm = ceil(n); total = perArm * (1 + treatmentArms). Deterministic; the LLM never supplies these numbers.
 * Note: ExPilot's decision rule is Bayesian, so this is a planning heuristic for how long to run, not a guarantee.
 */
export function sampleSize(input: SampleSizeInput): SampleSizePlan {
  const nominalAlpha = input.alpha ?? 0.05;
  const power = input.power ?? 0.8;
  const arms = input.treatmentArms ?? 1;
  const p1 = input.baselineRate;
  if (!(p1 > 0 && p1 < 1)) throw new RangeError(`baselineRate must be in (0,1), got ${p1}`);
  if (!(input.mde > 0)) throw new RangeError(`mde must be > 0, got ${input.mde}`);
  if (!(nominalAlpha > 0 && nominalAlpha < 1) || !(power > 0 && power < 1)) throw new RangeError("alpha and power must be in (0,1)");
  if (!Number.isInteger(arms) || arms < 1) throw new RangeError(`treatmentArms must be a positive integer, got ${arms}`);
  const alpha = nominalAlpha / arms;
  const down = input.direction === "down";
  const p2 = down ? p1 * (1 - input.mde) : p1 * (1 + input.mde);
  if (down && !(p2 > 0)) throw new RangeError(`a "down" primary needs mde < 1, got ${input.mde}`);
  if (!(p2 < 1)) throw new RangeError(`baselineRate * (1 + mde) = ${p2} must be < 1`);
  const zA = normalQuantile(1 - alpha / 2);
  const zB = normalQuantile(power);
  const pbar = (p1 + p2) / 2;
  const num = zA * Math.sqrt(2 * pbar * (1 - pbar)) + zB * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  const n = (num * num) / ((p2 - p1) * (p2 - p1));
  if (!Number.isFinite(n)) throw new RangeError("sample size is not finite for this input");
  const perArm = Math.max(1, Math.ceil(n - 1e-9));
  return {
    method: "two-proportion-z",
    alpha,
    power,
    baselineRate: p1,
    mde: input.mde,
    perArm,
    total: perArm * (1 + arms),
  };
}
