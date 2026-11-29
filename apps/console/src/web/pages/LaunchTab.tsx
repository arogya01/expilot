import { useState } from "react";
import type { LaunchDossier, PreflightCheck } from "@expilot/contracts";
import { api } from "../api.js";
import { useAction, useAsync } from "../hooks.js";
import { ApproverField, Badge, Card, ErrorBox, Loading } from "../components/ui.js";
import type { Health } from "../api.js";
import { formatTime } from "../format.js";
import type { TabProps } from "./ExperimentPage.js";

const GLYPH: Record<PreflightCheck["status"], string> = { pass: "✓", fail: "✕", warn: "!", skip: "–" };
const WORD: Record<PreflightCheck["status"], string> = { pass: "Pass", fail: "Fail", warn: "Warning", skip: "Skipped" };

export function Checklist({ checks }: { checks: PreflightCheck[] }) {
  return (
    <div>
      {checks.map((c) => (
        <div className="check" key={c.id}>
          <span className={`glyph ${c.status}`} aria-hidden="true">{GLYPH[c.status]}</span>
          <div>
            <div className="row">
              <strong>{c.title}</strong>
              <Badge tone={c.status === "pass" ? "good" : c.status === "fail" ? "bad" : c.status === "warn" ? "warn" : ""}>{WORD[c.status]}</Badge>
              {c.blocking && c.status === "fail" && <Badge tone="bad">blocks launch</Badge>}
            </div>
            <p className="muted">{c.detail}</p>
            {c.remediation && c.status !== "pass" && (
              <div className="fix"><strong>Fix:</strong> {c.remediation}</div>
            )}
            {c.evidence.length > 0 && (
              <details>
                <summary>Evidence ({c.evidence.length})</summary>
                <ul className="small mono" style={{ margin: "4px 0 0", paddingLeft: "1.2em" }}>
                  {c.evidence.map((e) => <li key={e}>{e}</li>)}
                </ul>
              </details>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function Gate1({ dossier, experimentKey, onLaunched, health }: { dossier: LaunchDossier; experimentKey: string; onLaunched: () => void; health: Health | undefined }) {
  const [typed, setTyped] = useState("");
  const launch = useAction(api.launch);
  const gate = dossier.gate;
  if (!gate) {
    return (
      <div className="gate danger">
        <h2>Approval Gate 1 is blocked</h2>
        <p>Blocking preflight checks failed. Fix them and re-run preflight; ExPilot will not create or start anything until they pass.</p>
      </div>
    );
  }
  const matches = typed === gate.expectedConfirmation;
  const submit = async () => {
    const r = await launch.run(experimentKey, { typedConfirmation: typed });
    if (r) onLaunched();
  };
  return (
    <form className="gate" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2>Approval Gate 1: Launch experiment</h2>
      <p>This creates or reuses the flag, variants, metrics and experiment in Flagsmith and starts it. Single-use approval is minted only from exact typed confirmation.</p>
      <ul className="small" style={{ margin: 0, paddingLeft: "1.2em" }}>
        {gate.summary.map((s) => <li key={s}>{s}</li>)}
      </ul>
      <div className="field">
        <label htmlFor="g1">Type <code>{gate.expectedConfirmation}</code> to approve</label>
        <input id="g1" className={`input mono ${matches ? "ok" : ""}`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} aria-describedby="g1h" />
        <span id="g1h" className="small muted">Exact match, case-sensitive.</span>
      </div>
      <ApproverField approver={health?.approver} gates={health?.gates} />
      <ErrorBox error={launch.error} />
      <div className="row">
        <button className="btn primary" type="submit" disabled={!matches || launch.busy || health?.gates === "cli-only"}>{launch.busy ? "Launching..." : "Approve and launch"}</button>
      </div>
    </form>
  );
}

export function LaunchTab({ view, reload, health }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const launched = view.state.lifecycle !== "locked";
  const dossier = useAsync(async () => (launched ? null : api.launchDossier(key)), [key, launched]);

  if (launched) {
    const f = view.state.flagsmith;
    return (
      <div className="stack">
        <div className="success" role="status">Launched {formatTime(view.state.launchedAt)}. Approval Gate 1 is complete; the approval has been consumed and recorded in the Audit Record.</div>
        {f && (
          <Card title="Flagsmith objects">
            <dl className="kv">
              <dt>Feature id</dt><dd>{f.featureId}</dd>
              <dt>Experiment id</dt><dd>{f.experimentId}</dd>
              <dt>Status</dt><dd><Badge tone={f.status === "running" ? "good" : ""}>{f.status}</Badge></dd>
              <dt>Started</dt><dd>{formatTime(f.startedAt)}</dd>
              <dt>Variant option ids</dt><dd>{Object.entries(f.mvOptionIds).map(([k, id]) => <code key={k} style={{ marginRight: 6 }}>{k}={id}</code>)}</dd>
            </dl>
          </Card>
        )}
      </div>
    );
  }

  return (
    <div className="stack">
      <ErrorBox error={dossier.error} />
      {dossier.loading && !dossier.data && <Loading />}
      {dossier.data && (
        <>
          <Card
            title="Preflight"
            hint="Deterministic checks, no LLM."
            right={<><Badge tone={dossier.data.preflight.passed ? "good" : "bad"}>{dossier.data.preflight.passed ? "Ready to launch" : "Blocked"}</Badge><button className="btn small" type="button" onClick={dossier.reload} disabled={dossier.loading}>Re-run</button></>}
          >
            <Checklist checks={dossier.data.preflight.checks} />
          </Card>
          <Card title="Planned Flagsmith actions" hint="Read-only inspection (list, then create).">
            {dossier.data.plannedSteps.length === 0 ? <p className="muted">Nothing planned.</p> : (
              <ol style={{ margin: 0, paddingLeft: "1.2em", display: "grid", gap: 4 }}>
                {dossier.data.plannedSteps.map((s) => (
                  <li key={s.description}>{s.description} <Badge tone={s.disposition === "create" ? "info" : ""}>{s.disposition === "create" ? "will create" : "exists, will reuse"}</Badge></li>
                ))}
              </ol>
            )}
          </Card>
          {dossier.data.preflight.checks.some((c) => c.status === "skip") && (
            <div className="fix" role="alert">
              <strong>Code checks skipped.</strong> This experiment has no target repository, so SDK versions, events URL, variation keys and tracked metric events were not verified against code.
            </div>
          )}
          <Gate1 dossier={dossier.data} experimentKey={key} onLaunched={reload} health={health} />
        </>
      )}
    </div>
  );
}
