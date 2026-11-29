import { betaQuantile, type BetaParams } from "./beta.js";

// 16-point Gauss-Legendre nodes/weights on [-1, 1] are computed once (Newton on P_16) rather than typed in.
const GL_N = 16;
const { nodes: GL_NODES, weights: GL_WEIGHTS } = gaussLegendre(GL_N);

function gaussLegendre(n: number): { nodes: number[]; weights: number[] } {
  const nodes: number[] = new Array<number>(n).fill(0);
  const weights: number[] = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let x = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let dp = 1;
    for (let iter = 0; iter < 100; iter++) {
      let p0 = 1;
      let p1 = x;
      for (let k = 2; k <= n; k++) {
        const p2 = ((2 * k - 1) * x * p1 - (k - 1) * p0) / k;
        p0 = p1;
        p1 = p2;
      }
      dp = (n * (x * p1 - p0)) / (x * x - 1);
      const dx = p1 / dp;
      x -= dx;
      if (Math.abs(dx) < 1e-15) break;
    }
    nodes[i] = x;
    weights[i] = 2 / ((1 - x * x) * dp * dp);
  }
  return { nodes, weights };
}

/** Composite 16-point Gauss-Legendre over [lo, hi] with `panels` equal panels. */
export function integrate(f: (x: number) => number, lo: number, hi: number, panels = 48): number {
  if (!(hi > lo)) return 0;
  const h = (hi - lo) / panels;
  let total = 0;
  for (let p = 0; p < panels; p++) {
    const a = lo + p * h;
    const mid = a + h / 2;
    const half = h / 2;
    let s = 0;
    for (let i = 0; i < GL_N; i++) s += (GL_WEIGHTS[i] as number) * f(mid + half * (GL_NODES[i] as number));
    total += s * half;
  }
  return total;
}

const TAIL = 1e-12;

/** Integration support that holds all but ~2e-12 of the mass of Beta(p). */
export function betaSupport(p: BetaParams): [number, number] {
  const lo = betaQuantile(TAIL, p.alpha, p.beta);
  const hi = betaQuantile(1 - TAIL, p.alpha, p.beta);
  return [lo, hi];
}
