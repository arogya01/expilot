import type { BetaParams } from "./beta.js";
import { flip } from "./beta.js";
import type { GoodDirection } from "./compare.js";

/** mulberry32: small, fast, deterministic PRNG. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rng: () => number): number {
  const u = 1 - rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Marsaglia-Tsang Gamma(shape, 1) sampler. */
export function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) return sampleGamma(shape + 1, rng) * Math.pow(1 - rng(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(p: BetaParams, rng: () => number): number {
  const a = sampleGamma(p.alpha, rng);
  const b = sampleGamma(p.beta, rng);
  return a / (a + b);
}

/** Seeded Monte Carlo estimate of P(arm i is best) for every arm. Fallback / cross-check for the exact integral. */
export function probBestMonteCarlo(
  arms: readonly BetaParams[],
  direction: GoodDirection = "up",
  seed = 1,
  draws = 100_000,
): number[] {
  const rng = createRng(seed);
  const os = direction === "down" ? arms.map(flip) : arms;
  const wins = new Array<number>(os.length).fill(0);
  for (let n = 0; n < draws; n++) {
    let best = -1;
    let bestIdx = 0;
    for (let i = 0; i < os.length; i++) {
      const s = sampleBeta(os[i] as BetaParams, rng);
      if (s > best) {
        best = s;
        bestIdx = i;
      }
    }
    wins[bestIdx] = (wins[bestIdx] as number) + 1;
  }
  return wins.map((w) => w / draws);
}

/** Seeded Monte Carlo estimate of P(T beats C). */
export function probBeatsControlMonteCarlo(t: BetaParams, c: BetaParams, direction: GoodDirection = "up", seed = 1, draws = 100_000): number {
  return probBestMonteCarlo([c, t], direction, seed, draws)[1] ?? Number.NaN;
}
