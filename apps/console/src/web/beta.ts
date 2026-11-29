/** Beta(alpha, beta) density helpers for the posterior chart. Pure, no dependencies. */

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

export function lnGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let a = 0.99999999999980993;
  for (let i = 0; i < LANCZOS.length; i++) a += (LANCZOS[i] as number) / (z + i + 1);
  const t = z + LANCZOS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

export function betaPdf(x: number, alpha: number, beta: number): number {
  if (x <= 0 || x >= 1) return 0;
  const logB = lnGamma(alpha) + lnGamma(beta) - lnGamma(alpha + beta);
  return Math.exp((alpha - 1) * Math.log(x) + (beta - 1) * Math.log1p(-x) - logB);
}

export interface DensityArm {
  key: string;
  alpha: number;
  beta: number;
}
export interface DensityCurve {
  key: string;
  points: { x: number; y: number }[];
}
export interface Density {
  xMin: number;
  xMax: number;
  yMax: number;
  curves: DensityCurve[];
}

/** Sample every arm's density on a shared x-range covering mean +/- 5 sd of all arms. */
export function densityCurves(arms: DensityArm[], steps = 160): Density {
  let lo = Infinity;
  let hi = -Infinity;
  for (const a of arms) {
    const n = a.alpha + a.beta;
    const mean = a.alpha / n;
    const sd = Math.sqrt((a.alpha * a.beta) / (n * n * (n + 1)));
    lo = Math.min(lo, mean - 5 * sd);
    hi = Math.max(hi, mean + 5 * sd);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return { xMin: 0, xMax: 1, yMax: 1, curves: [] };
  const xMin = Math.max(0, lo);
  const xMax = Math.min(1, hi);
  let yMax = 0;
  const curves = arms.map((a) => {
    const points = Array.from({ length: steps + 1 }, (_, i) => {
      const x = xMin + ((xMax - xMin) * i) / steps;
      const y = betaPdf(x, a.alpha, a.beta);
      if (y > yMax) yMax = y;
      return { x, y };
    });
    return { key: a.key, points };
  });
  return { xMin, xMax, yMax: yMax || 1, curves };
}
