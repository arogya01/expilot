import type { ArmPosterior } from "@expilot/contracts";
import { densityCurves } from "../beta.js";
import { pct } from "../format.js";

export const seriesColor = (index: number): string => `var(--s${Math.min(index, 3)})`;

const W = 640;
const H = 270;
const M = { l: 12, r: 12, t: 10, b: 58 };

/** Posterior densities of the conversion rate per arm, with 95% credible interval whiskers. Inline SVG, no chart library. */
export function DensityChart({ arms }: { arms: ArmPosterior[] }) {
  const d = densityCurves(arms.map((a) => ({ key: a.variantKey, alpha: a.posterior.alpha, beta: a.posterior.beta })));
  if (d.curves.length === 0) return null;
  const px = (x: number) => M.l + ((x - d.xMin) / (d.xMax - d.xMin)) * (W - M.l - M.r);
  const py = (y: number) => H - M.b - (y / d.yMax) * (H - M.t - M.b);
  const ticks = Array.from({ length: 6 }, (_, i) => d.xMin + ((d.xMax - d.xMin) * i) / 5);
  const summary = arms.map((a) => `${a.variantKey}: mean ${pct(a.posterior.mean, 2)}, 95% interval ${pct(a.posterior.ci95Low, 2)} to ${pct(a.posterior.ci95High, 2)}`).join("; ");
  return (
    <div>
      <div className="legend" aria-hidden="true">
        {arms.map((a, i) => (
          <span key={a.variantKey}>
            <i style={{ background: seriesColor(i) }} />
            {a.isControl && a.variantKey === "control" ? "Control" : a.variantKey}
            {a.isControl && a.variantKey !== "control" ? " (control)" : ""}
          </span>
        ))}
      </div>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Posterior distributions of conversion rate. ${summary}`}>
        <line className="axis" x1={M.l} x2={W - M.r} y1={H - M.b} y2={H - M.b} />
        {ticks.map((t, ti) => (
          <g key={t}>
            <line className="axis" x1={px(t)} x2={px(t)} y1={H - M.b} y2={H - M.b + 4} />
            <text x={px(t)} y={H - M.b + 17} textAnchor={ti === 0 ? "start" : ti === ticks.length - 1 ? "end" : "middle"}>
              {pct(t, 1)}
            </text>
          </g>
        ))}
        {d.curves.map((c, i) => {
          const line = c.points.map((p, j) => `${j === 0 ? "M" : "L"}${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ");
          const first = c.points[0]!;
          const last = c.points[c.points.length - 1]!;
          return (
            <g key={c.key}>
              <path d={`${line} L${px(last.x).toFixed(1)},${py(0)} L${px(first.x).toFixed(1)},${py(0)} Z`} fill={seriesColor(i)} opacity={0.18} />
              <path d={line} fill="none" stroke={seriesColor(i)} strokeWidth={2} />
            </g>
          );
        })}
        {arms.map((a, i) => {
          const y = H - M.b + 30 + i * 8;
          const lo = Math.max(px(a.posterior.ci95Low), M.l);
          const hi = Math.min(px(a.posterior.ci95High), W - M.r);
          return (
            <g key={a.variantKey}>
              <line x1={lo} x2={hi} y1={y} y2={y} stroke={seriesColor(i)} strokeWidth={3} strokeLinecap="round" />
              <circle cx={px(a.posterior.mean)} cy={y} r={3.5} fill="var(--surface)" stroke={seriesColor(i)} strokeWidth={2} />
            </g>
          );
        })}
        <text x={M.l} y={H - 2}>
          bars: 95% credible interval, dot: posterior mean
        </text>
      </svg>
    </div>
  );
}
