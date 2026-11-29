import type { Posterior } from "@expilot/contracts";
import { lnBeta, regularizedBeta } from "./special.js";

/** Beta(1,1) prior. Posterior after `conversions` of `identities`. */
export function betaPosterior(identities: number, conversions: number): Posterior {
  if (!Number.isInteger(identities) || !Number.isInteger(conversions) || identities < 0 || conversions < 0 || conversions > identities) {
    throw new RangeError(`invalid counts: ${conversions} conversions of ${identities} identities`);
  }
  const alpha = 1 + conversions;
  const beta = 1 + identities - conversions;
  return {
    alpha,
    beta,
    mean: alpha / (alpha + beta),
    ci95Low: betaQuantile(0.025, alpha, beta),
    ci95High: betaQuantile(0.975, alpha, beta),
  };
}

export interface BetaParams {
  readonly alpha: number;
  readonly beta: number;
}

export function betaCdf(x: number, p: BetaParams): number {
  return regularizedBeta(x, p.alpha, p.beta);
}

export function betaPdf(x: number, p: BetaParams): number {
  if (x <= 0 || x >= 1) return 0;
  return Math.exp((p.alpha - 1) * Math.log(x) + (p.beta - 1) * Math.log1p(-x) - lnBeta(p.alpha, p.beta));
}

/** Beta quantile by bisection on the CDF. */
export function betaQuantile(q: number, alpha: number, beta: number): number {
  if (!(q >= 0 && q <= 1)) throw new RangeError(`quantile must be in [0,1], got ${q}`);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (regularizedBeta(mid, alpha, beta) < q) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Reflect the variable x -> 1 - x: turns "lower is better" into "higher is better". Beta(a,b) -> Beta(b,a). */
export function flip(p: BetaParams): BetaParams {
  return { alpha: p.beta, beta: p.alpha };
}
