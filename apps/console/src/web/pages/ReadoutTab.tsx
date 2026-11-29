import { useState } from "react";
import type { Effect, GuardrailReport, ReadoutRecord, StatsReport } from "@expilot/contracts";
import { api } from "../api.js";
import { useAction, useNow } from "../hooks.js";
import { Badge, Bar, Card, DecisionBanner, Empty, ErrorBox } from "../components/ui.js";
import { DensityChart, seriesColor } from "../components/DensityChart.js";
import { cooldownRemaining, formatDuration, formatTime, int, pct, signedPct } from "../format.js";
import type { TabProps } from "./ExperimentPage.js";

const COOLDOWN = 300;

export function SrmCard({ srm }: { srm: StatsReport["srm"] }) {
  const state = !srm.evaluated ? "waiting" : srm.flagged ? "failed" : "ok";
  return (
    <Card
      title="Sample ratio (SRM)"
      right={
        state === "waiting" ? <Badge>Not evaluated yet</Badge> : state === "failed" ? <Badge tone="bad">SRM failed</Badge> : <Badge tone="good">Split verified</Badge>
      }
    >
      {!srm.evaluated ? (
        <p className="muted">SRM is evaluated once at least {srm.minTotalIdentities} total identities are exposed. Observed so far: {int(Object.values(srm.observed).reduce((a, b) => a + b, 0))}.</p>
      ) : (
        <p>
          Chi-square {srm.chiSquare === null ? "n/a" : srm.chiSquare.toFixed(2)} on {srm.degreesOfFreedom} d.f., p = {srm.pValue === null ? "n/a" : srm.pValue < 0.0001 ? srm.pValue.toExponential(2) : srm.pValue.toFixed(4)}; fails below {srm.alpha}.
        </p>
      )}
      <div className="scroll-x" style={{ marginTop: 10 }}>
        <table>
          <thead><tr><th>Arm</th><th className="num">Observed</th><th className="num">Expected share</th></tr></thead>
          <tbody>
            {Object.entries(srm.observed).map(([k, n]) => (
              <tr key={k}><td><code>{k}</code></td><td className="num">{int(n)}</td><td className="num">{pct(srm.expectedShares[k] ?? null, 1)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function Guardrails({ guardrails, threshold }: { guardrails: GuardrailReport[]; threshold: number }) {
  return (
    <Card title="Guardrails" hint={`Roll back fires when P(harm beyond tolerance) reaches ${pct(threshold, 0)}.`}>
      {guardrails.length === 0 ? <p className="muted">No guardrails in this Experiment Plan.</p> : (
        <div className="stack">
          {guardrails.map((g) => (
            <div key={g.event}>
              <div className="row">
                <strong><code>{g.event}</code></strong>
                <span className="muted small">{g.direction === "up" ? "higher is better" : "lower is better"}, tolerance {pct(g.tolerance, 1)}</span>
                <span className="spacer" />
                {!g.inference.visible ? <Badge>Inference hidden</Badge> : g.breached ? <Badge tone="bad">Breached</Badge> : <Badge tone="good">Within tolerance</Badge>}
              </div>
              {!g.inference.visible ? <p className="small muted">{g.inference.hiddenReason ?? "Not enough data."}</p> : g.comparisons.map((c) => (
                <div key={c.variantKey} style={{ marginTop: 8 }}>
                  <div className="row small"><code>{c.variantKey}</code><span>P(harm) <strong>{pct(c.pHarm, 1)}</strong></span><span className="muted">change {signedPct(c.relativeChange.median)} (95% CI {signedPct(c.relativeChange.ci95Low)} to {signedPct(c.relativeChange.ci95High)})</span></div>
                  <Bar value={c.pHarm} marker={threshold} tone={c.breached ? "bad" : ""} />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function SampleCard({ sample }: { sample: StatsReport["sample"] }) {
  return (
    <Card title="Sample progress" hint="Against the minimum defined in the Experiment Plan.">
      <div className="row"><span className="big">{pct(sample.progress, 0)}</span><span className="muted">of the minimum, slowest arm</span></div>
      <div style={{ margin: "10px 0 14px" }}><Bar value={sample.progress} tone={sample.minSampleReached ? "good" : ""} /></div>
      <div className="stack" style={{ gap: 8 }}>
        {sample.arms.map((a) => (
          <div key={a.variantKey}>
            <div className="row small"><code>{a.variantKey}</code><span className="mono">{int(a.identities)} / {int(sample.minIdentitiesPerArm)} identities</span><span className="muted">{int(a.conversions)} conversions</span></div>
            <Bar value={a.fractionOfMin} />
          </div>
        ))}
      </div>
      <dl className="kv" style={{ marginTop: 14 }}>
        <dt>Minimum sample</dt><dd>{sample.minSampleReached ? <Badge tone="good">Reached</Badge> : <Badge>Not reached</Badge>}</dd>
        <dt>Minimum duration</dt><dd>{sample.minDurationReached ? <Badge tone="good">Reached</Badge> : <Badge>Not reached</Badge>} <span className="muted small">{sample.elapsedHours === null ? "" : `${sample.elapsedHours.toFixed(1)} h of ${sample.minDurationHours} h`}</span></dd>
        <dt>Maximum sample</dt><dd>{sample.maxSampleReached ? <Badge tone="warn">Reached</Badge> : <span className="muted">{int(sample.maxIdentitiesPerArm)} per arm</span>}</dd>
      </dl>
    </Card>
  );
}

export function PrimaryCard({ report }: { report: StatsReport }) {
  const p = report.primary;
  return (
    <Card title={`Primary metric: ${p.event}`} hint={`${p.direction === "up" ? "Higher" : "Lower"} is better. Independent Beta-Binomial posteriors from raw counts.`}>
      {!p.inference.visible ? (
        <div className="notice" role="status">Inference hidden: {p.inference.hiddenReason ?? "not enough data"}. Flagsmith hides it below 50 identities and 5 conversions per arm, and ExPilot mirrors that threshold.</div>
      ) : (
        <DensityChart arms={p.arms} />
      )}
      <div className="scroll-x" style={{ marginTop: 12 }}>
        <table>
          <thead><tr><th>Arm</th><th className="num">Identities</th><th className="num">Conversions</th><th className="num">Rate</th><th className="num">95% CI</th><th className="num">P(best)</th></tr></thead>
          <tbody>
            {p.arms.map((a, i) => (
              <tr key={a.variantKey}>
                <td><span style={{ color: seriesColor(i) }} aria-hidden="true">■ </span><code>{a.variantKey}</code>{a.isControl ? " (Control)" : ""}</td>
                <td className="num">{int(a.identities)}</td><td className="num">{int(a.conversions)}</td>
                <td className="num">{pct(a.rate, 2)}</td>
                <td className="num">{pct(a.posterior.ci95Low, 2)} to {pct(a.posterior.ci95High, 2)}</td>
                <td className="num">{pct(a.pBest, 1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {p.comparisons.map((c) => (
        <div key={c.variantKey} className="grid" style={{ marginTop: 16, alignItems: "start" }}>
          <div>
            <div className="small muted"><code>{c.variantKey}</code> vs Control</div>
            <div className="big">{pct(c.pBeatsControl, 1)}</div>
            <div className="small muted" style={{ marginBottom: 6 }}>P(beats Control), ship threshold {pct(0.95, 0)}+</div>
            <Bar value={c.pBeatsControl} marker={0.95} tone={c.pBeatsControl >= 0.95 ? "good" : ""} />
          </div>
          <div>
            <div className="small muted">Relative lift</div>
            <div className="big">{signedPct(c.relativeLift.median)}</div>
            <div className="small muted">95% credible interval {signedPct(c.relativeLift.ci95Low)} to {signedPct(c.relativeLift.ci95High)}</div>
            <div className="small" style={{ marginTop: 6 }}>Expected loss if shipped <strong>{pct(c.expectedLoss.ifShipVariant, 3)}</strong>, if Control kept <strong>{pct(c.expectedLoss.ifKeepControl, 3)}</strong></div>
          </div>
        </div>
      ))}
    </Card>
  );
}

export function CrossCheckCard({ cc }: { cc: StatsReport["crossCheck"] }) {
  const tone = cc.status === "agree" ? "good" : cc.status === "disagree" ? "bad" : cc.status === "minor_disagreement" ? "warn" : "";
  return (
    <Card title="Cross-check vs Flagsmith" hint="Beta-Binomial vs Flagsmith normal approximation; small gaps are expected." right={<Badge tone={tone}>{cc.status.replace(/_/g, " ")}</Badge>}>
      {cc.rows.length > 0 && (
        <div className="scroll-x">
          <table>
            <thead><tr><th>Variant</th><th className="num">ExPilot P(beats Control)</th><th className="num">Flagsmith chance to win</th><th className="num">Gap</th></tr></thead>
            <tbody>
              {cc.rows.map((r) => (
                <tr key={`${r.metricName}-${r.variantKey}`}><td><code>{r.variantKey}</code></td><td className="num">{pct(r.expilotPBeatsControl, 1)}</td><td className="num">{pct(r.flagsmithChanceToWin, 1)}</td><td className="num">{r.absDiff === null ? "n/a" : pct(r.absDiff, 1)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cc.notes.map((n) => <p key={n} className="small muted" style={{ marginTop: 8 }}>{n}</p>)}
    </Card>
  );
}

export function MemoCard({ memo, mockLlm }: { memo: ReadoutRecord["memo"]; mockLlm: boolean }) {
  const ai = memo.source === "llm";
  return (
    <div className="memo">
      <div className="row">
        <strong>{memo.headline}</strong>
        <span className="spacer" />
        <Badge tone="good" title="A validator rejects any memo containing a number not present in the computed stats">
          Numbers verified against computed stats
        </Badge>
      </div>
      <p>{memo.summary}</p>
      {memo.bullets.length > 0 && (
        <ul>
          {memo.bullets.map((b) => <li key={b}>{b}</li>)}
        </ul>
      )}
      <p><strong>Recommendation:</strong> {memo.recommendation}</p>
      {memo.caveats.length > 0 && (
        <details>
          <summary>Caveats ({memo.caveats.length})</summary>
          <ul>{memo.caveats.map((c) => <li key={c}>{c}</li>)}</ul>
        </details>
      )}
      <p className="small muted">
        {ai
          ? `Narrated by ${mockLlm ? "mock AI" : "Claude"} over computed stats. Decision comes from locked rules, not AI.`
          : "Deterministic summary over computed stats. Decision comes from locked rules, not AI."}{" "}
        Generated {formatTime(memo.generatedAt)}.
      </p>
    </div>
  );
}

type PresetId = "winner" | "guardrail" | "early";

function presetConfig(preset: PresetId, minPerArm: number): { users: number; lift: number; harm: number; title: string; subtitle: string } {
  const fullUsers = Math.max(400, Math.ceil(minPerArm * 2.4));
  const winLift = minPerArm <= 200 ? 100 : 30;
  switch (preset) {
    case "winner":
      return {
        users: fullUsers,
        lift: winLift,
        harm: 0,
        title: "Clear winner",
        subtitle: `${int(fullUsers)} users · +${winLift}% primary, 0% guardrail`,
      };
    case "guardrail":
      return {
        users: fullUsers,
        lift: winLift,
        harm: 120,
        title: "Guardrail breach",
        subtitle: `${int(fullUsers)} users · +${winLift}% primary, +120% guardrail`,
      };
    case "early": {
      const earlyUsers = Math.min(150, Math.max(60, Math.floor(minPerArm * 0.6)));
      return {
        users: earlyUsers,
        lift: 30,
        harm: 0,
        title: "Early peek",
        subtitle: `${int(earlyUsers)} users · below minimum sample`,
      };
    }
  }
}

export function SimulatePanel({ view, reload, health }: TabProps) {
  const live = health?.flagsmith === "live";
  const b = view.prereg.body;
  const key = b.experimentKey;
  const firstVar = b.variations[0]?.key;
  const guard = b.guardrails[0];

  const [preset, setPreset] = useState<PresetId>("winner");
  const initial = presetConfig("winner", b.minIdentitiesPerArm);
  const [users, setUsers] = useState(String(initial.users));
  const [lifts, setLifts] = useState<Record<string, string>>(() =>
    Object.fromEntries(b.variations.map((v, i) => [v.key, i === 0 ? String(initial.lift) : "0"])),
  );
  const [harm, setHarm] = useState(String(initial.harm));
  const [typed, setTyped] = useState("");
  const sim = useAction(api.simulate);

  const selectPreset = (next: PresetId) => {
    setPreset(next);
    const cfg = presetConfig(next, b.minIdentitiesPerArm);
    setUsers(String(cfg.users));
    setLifts(Object.fromEntries(b.variations.map((v, i) => [v.key, i === 0 ? String(cfg.lift) : "0"])));
    setHarm(String(cfg.harm));
  };

  const run = async () => {
    const effects: Effect[] = [];
    for (const v of b.variations) {
      const l = Number(lifts[v.key] ?? "0");
      if (l !== 0) effects.push({ variation: v.key, event: b.primaryMetric.metric.event, relativeLift: l / 100 });
    }
    const h = Number(harm);
    if (guard && firstVar && h !== 0) effects.push({ variation: firstVar, event: guard.metric.event, relativeLift: h / 100 });
    const r = await sim.run(key, { users: Number(users), effects, ...(live ? { typedConfirmation: typed } : {}) });
    if (r) reload();
  };

  const usersOk = Number.isInteger(Number(users)) && Number(users) >= 1 && Number(users) <= 50000;
  const liftsOk = Object.values(lifts).concat(harm).every((x) => Number.isFinite(Number(x)) && Number(x) > -100);
  const presets: PresetId[] = ["winner", "guardrail", "early"];

  return (
    <Card
      title="Send Simulated traffic"
      hint="Dispatches real Flagsmith SDK exposures and conversion events. Every readout marks this traffic as simulated."
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="segmented" role="radiogroup" aria-label="Traffic scenario presets">
          {presets.map((id) => {
            const cfg = presetConfig(id, b.minIdentitiesPerArm);
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={preset === id}
                className="seg-opt"
                onClick={() => selectPreset(id)}
              >
                <strong>{cfg.title}</strong>
                <span>{cfg.subtitle}</span>
              </button>
            );
          })}
        </div>

        <details className="inline-drawer">
          <summary>Custom traffic parameters</summary>
          <div className="grid" style={{ marginTop: 12 }}>
            <div className="field">
              <label htmlFor="su">Users (1 to 50,000)</label>
              <input id="su" className="input mono" inputMode="numeric" value={users} onChange={(e) => setUsers(e.target.value)} />
            </div>
            {b.variations.map((v) => (
              <div className="field" key={v.key}>
                <label htmlFor={`l-${v.key}`}><code>{v.key}</code> lift on <code>{b.primaryMetric.metric.event}</code> (%)</label>
                <input
                  id={`l-${v.key}`}
                  className="input mono"
                  inputMode="decimal"
                  value={lifts[v.key] ?? "0"}
                  onChange={(e) => setLifts({ ...lifts, [v.key]: e.target.value })}
                />
              </div>
            ))}
            {guard && firstVar && (
              <div className="field">
                <label htmlFor="sh"><code>{firstVar}</code> change on guardrail <code>{guard.metric.event}</code> (%)</label>
                <input id="sh" className="input mono" inputMode="decimal" value={harm} onChange={(e) => setHarm(e.target.value)} />
              </div>
            )}
          </div>
        </details>

        {live && (
          <div className="field">
            <div className="fix" role="alert">
              <strong>Live Flagsmith environment.</strong> This sends synthetic exposures and events to a real environment. Only run against a non-production sandbox.
            </div>
            <label htmlFor="sc">Type <code>{key}</code> to approve simulated traffic</label>
            <input
              id="sc"
              className={`input mono ${typed === key ? "ok" : ""}`}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        )}

        <div className="row">
          <button
            className="btn"
            type="button"
            disabled={sim.busy || !usersOk || !liftsOk || (live && typed !== key)}
            onClick={() => void run()}
          >
            {sim.busy ? "Sending traffic..." : `Send ${int(Number(users) || 0)} simulated users`}
          </button>
        </div>

        <ErrorBox error={sim.error} />
        {sim.result && (
          <div className="notice" role="status">
            Sent {int(sim.result.identitiesRequested)} simulated users ({Object.entries(sim.result.exposedByVariant).map(([k, n]) => `${k}: ${int(n)}`).join(", ")}; {int(sim.result.notExposed)} not exposed). Check latest results below.
          </div>
        )}
      </div>
    </Card>
  );
}

export function ReadoutTab({ view, reload, health }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const now = useNow();
  const ro = useAction(api.readout);
  const record = [ro.result, view.latestReadout].filter((r): r is ReadoutRecord => !!r).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null;
  const launched = view.state.lifecycle === "launched";
  const remaining = cooldownRemaining(view.state.lastRefreshRequestedAt, COOLDOWN, now);
  const act = async (refresh: boolean) => {
    const r = await ro.run(key, { refresh });
    if (r) reload();
  };

  if (view.state.lifecycle === "locked") {
    return <Card><Empty title="Not launched yet">Approve launch at Approval Gate 1 first.</Empty></Card>;
  }
  return (
    <div className="stack">
      {launched && <SimulatePanel view={view} reload={reload} health={health} />}
      <Card title="Readout" hint={record ? `Computed ${formatTime(record.at)}${record.report.asOf ? `, Flagsmith data as of ${formatTime(record.report.asOf)}` : ""}` : "No readout computed yet."}>
        <div className="row">
          <button className="btn primary" type="button" disabled={ro.busy || remaining > 0} onClick={() => void act(true)}>
            {ro.busy ? "Working..." : remaining > 0 ? `Refresh available in ${formatDuration(remaining)}` : "Refresh from Flagsmith"}
          </button>
          <button className="btn" type="button" disabled={ro.busy} onClick={() => void act(false)}>Recompute from cached data</button>
        </div>
        <div style={{ marginTop: 10 }}><ErrorBox error={ro.error} /></div>
      </Card>
      {!record ? (
        <Card><Empty title="No readout yet">Send Simulated traffic, then refresh from Flagsmith.</Empty></Card>
      ) : (
        <>
          {record.report.dataLabel === "simulated" && <div className="sim-ribbon" role="note">Simulated traffic: generated through the Flagsmith SDK, not real customers.</div>}
          <DecisionBanner decision={record.decision} />
          <div className="grid">
            <SampleCard sample={record.report.sample} />
            <SrmCard srm={record.report.srm} />
          </div>
          <PrimaryCard report={record.report} />
          <Guardrails guardrails={record.report.guardrails} threshold={view.prereg.body.stoppingRules.guardrailHarmThreshold} />
          <Card title="Grounded AI Summary"><MemoCard memo={record.memo} mockLlm={health?.llm === "mock"} /></Card>
          <CrossCheckCard cc={record.report.crossCheck} />
        </>
      )}
    </div>
  );
}
