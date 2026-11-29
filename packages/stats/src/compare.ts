import type { ExpectedLoss, LiftInterval } from "@expilot/contracts";
import { betaCdf, betaPdf, flip, type BetaParams } from "./beta.js";
import { betaSupport, integrate } from "./integrate.js";

/** "up": higher rate is better. "down": lower rate is better. */
export type GoodDirection = "up" | "down";

function oriented(p: BetaParams, direction: GoodDirection): BetaParams {
  return direction === "down" ? flip(p) : p;
}

/**
 * P(treatment better than control), pairwise, by numerical integration:
 *   P(T > C) = integral f_T(x) F_C(x) dx.
 * "Better" follows `direction` (down: P(rate_T < rate_C), computed on the reflected variable 1 - p).
 */
export function probBeatsControl(treatment: BetaParams, control: BetaParams, direction: GoodDirection = "up"): number {
  const t = oriented(treatment, direction);
  const c = oriented(control, direction);
  const [lo, hi] = betaSupport(t);
  return clamp01(integrate((x) => betaPdf(x, t) * betaCdf(x, c), lo, hi));
}

/**
 * P(arm i is best of ALL arms) for each arm, by numerical integration:
 *   P(i best) = integral f_i(x) * prod_{j != i} F_j(x) dx.
 * Best follows `direction` (down: the lowest rate). Ties have probability zero under continuous posteriors.
 */
export function probBest(arms: readonly BetaParams[], direction: GoodDirection = "up"): number[] {
  const os = arms.map((a) => oriented(a, direction));
  return os.map((arm, i) => {
    const [lo, hi] = betaSupport(arm);
    const others = os.filter((_, j) => j !== i);
    return clamp01(integrate((x) => betaPdf(x, arm) * others.reduce((acc, o) => acc * betaCdf(x, o), 1), lo, hi));
  });
}

/**
 * P(p_T < k * p_C) = integral f_C(y) F_T(min(k y, 1)) dy. The CDF of the ratio R = p_T / p_C at k.
 */
export function ratioCdf(treatment: BetaParams, control: BetaParams, k: number, panels = 32): number {
  if (!(k >= 0)) throw new RangeError(`ratio must be >= 0, got ${k}`);
  const [lo, hi] = betaSupport(control);
  return clamp01(integrate((y) => betaPdf(y, control) * betaCdf(Math.min(k * y, 1), treatment), lo, hi, panels));
}

/** Quantile of R = p_T / p_C (bisection on the exact integral CDF). */
export function ratioQuantile(treatment: BetaParams, control: BetaParams, q: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60 && ratioCdf(treatment, control, hi) < q; i++) hi *= 2;
  for (let i = 0; i < 80 && hi - lo > 1e-11; i++) {
    const mid = (lo + hi) / 2;
    if (ratioCdf(treatment, control, mid) < q) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Posterior of the relative change (p_T - p_C) / p_C. Raw sign (not direction-adjusted).
 * Mean uses E[R] = E[p_T] * E[1/p_C] with E[1/p_C] = (a + b - 1) / (a - 1) (needs alpha_C > 1; always true for Beta(1+x,...)
 * with at least one conversion). Quantiles come from the exact CDF, so no sampling noise.
 */
export function relativeChange(treatment: BetaParams, control: BetaParams): LiftInterval {
  const meanT = treatment.alpha / (treatment.alpha + treatment.beta);
  const invMeanC = control.alpha > 1 ? (control.alpha + control.beta - 1) / (control.alpha - 1) : Number.NaN;
  const toLift = (r: number): number => r - 1;
  return {
    median: toLift(ratioQuantile(treatment, control, 0.5)),
    mean: toLift(meanT * invMeanC),
    ci95Low: toLift(ratioQuantile(treatment, control, 0.025)),
    ci95High: toLift(ratioQuantile(treatment, control, 0.975)),
  };
}

/** E[(X - Y)+] for independent X ~ Beta(x), Y ~ Beta(y), via E[(X-y)+] = mu_X (1 - F_X'(y)) - y (1 - F_X(y)), X' ~ Beta(a+1, b). */
export function expectedPositivePart(x: BetaParams, y: BetaParams): number {
  const muX = x.alpha / (x.alpha + x.beta);
  const xSizeBiased: BetaParams = { alpha: x.alpha + 1, beta: x.beta };
  const [lo, hi] = betaSupport(y);
  const value = integrate((v) => betaPdf(v, y) * (muX * (1 - betaCdf(v, xSizeBiased)) - v * (1 - betaCdf(v, x))), lo, hi);
  return Math.max(0, value);
}

/** Expected loss in absolute rate points, direction-adjusted (>= 0). */
export function expectedLoss(treatment: BetaParams, control: BetaParams, direction: GoodDirection = "up"): ExpectedLoss {
  const t = oriented(treatment, direction);
  const c = oriented(control, direction);
  return { ifShipVariant: expectedPositivePart(c, t), ifKeepControl: expectedPositivePart(t, c) };
}

/**
 * Guardrail harm: P(treatment is worse than control by more than `tolerance`, relatively).
 *  direction "up"   (higher is better): harm = p_T < p_C * (1 - tolerance)
 *  direction "down" (lower is better):  harm = p_T > p_C * (1 + tolerance)
 */
export function probHarm(treatment: BetaParams, control: BetaParams, direction: GoodDirection, tolerance: number): number {
  if (!(tolerance >= 0)) throw new RangeError(`tolerance must be >= 0, got ${tolerance}`);
  if (direction === "up") return ratioCdf(treatment, control, 1 - tolerance);
  return clamp01(1 - ratioCdf(treatment, control, 1 + tolerance));
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
