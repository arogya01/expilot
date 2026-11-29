import { useState } from "react";
import type { CloseResult } from "@expilot/contracts";
import { api } from "../api.js";
import { useAction, useAsync } from "../hooks.js";
import { ApproverField, Badge, Card, DecisionBanner, DecisionBadge, Empty, ErrorBox, Loading } from "../components/ui.js";
import { CleanupView } from "../components/CleanupView.js";
import { formatTime } from "../format.js";
import type { TabProps } from "./ExperimentPage.js";

function Closed({ view, result }: { view: TabProps["view"]; result?: CloseResult }) {
  const c = view.state.closed;
  const saved = useAsync(() => (result ? Promise.resolve(null) : api.cleanupSaved(view.prereg.body.experimentKey)), [view.prereg.body.experimentKey, !!result]);
  return (
    <div className="stack">
      {c && (
        <div className="success" role="status">
          Closed {formatTime(c.at)}: rolled out <code>{c.chosenKey}</code> (decision was {c.decisionKind}).{c.overrideReason ? ` Override reason: ${c.overrideReason}` : ""}
        </div>
      )}
      {result?.notes?.map((n) => <div className="fix" role="note" key={n}>{n}</div>)}
      <Card title="Cleanup patch" hint="Collapses the experiment to the chosen variation. Review it, then apply it yourself.">
        {result ? <CleanupView result={result.cleanup} patch={null} commands={result.nextCommands} /> : saved.data ? <CleanupView result={saved.data.result} patch={saved.data.patch} /> : saved.loading ? <Loading /> : <ErrorBox error={saved.error} />}
      </Card>
    </div>
  );
}

export function CloseTab({ view, reload, health }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const keys = ["control", ...view.prereg.body.variations.map((v) => v.key)];
  const latest = view.latestReadout;
  const [chosen, setChosen] = useState<string>(latest?.decision.allowedCloseKeys[0] ?? latest?.decision.winner ?? "control");
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const close = useAction(api.close);
  const dossier = useAsync(async () => (latest && view.state.lifecycle === "launched" ? api.closeDossier(key, chosen) : null), [key, chosen, latest?.at, view.state.lifecycle]);

  if (view.state.lifecycle === "closed") return <Closed view={view} {...(close.result ? { result: close.result } : {})} />;
  if (view.state.lifecycle === "locked") return <Card><Empty title="Not launched yet">There is nothing to close.</Empty></Card>;
  if (!latest) return <Card><Empty title="Run a readout first">Gate 2 shows the pre-registered decision, so ExPilot needs a readout before you can close. Open the Readout tab and refresh.</Empty></Card>;

  const d = dossier.data;
  const requiresOverride = d?.requiresOverride ?? !latest.decision.allowedCloseKeys.includes(chosen);
  const matches = typed === chosen;
  const reasonOk = !requiresOverride || reason.trim().length > 0;
  const submit = async () => {
    const r = await close.run(key, {
      chosenKey: chosen,
      typedConfirmation: typed,
      ...(requiresOverride ? { overrideReason: reason.trim() } : {}),
    });
    if (r) reload();
  };

  if (close.result) return <Closed view={view} result={close.result} />;

  return (
    <div className="stack">
      <DecisionBanner decision={latest.decision} />
      <form className={`gate ${requiresOverride ? "danger" : ""}`} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div>
          <div className="eyebrow">Human gate 2</div>
          <h2>Close the experiment</h2>
        </div>
        <p>Pick what to roll out to everyone. ExPilot calls Flagsmith <code>complete/</code>, then prepares a cleanup patch. It does not apply the patch.</p>
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8 }}>
          <legend className="label" style={{ marginBottom: 6 }}>Roll out</legend>
          {keys.map((k) => {
            const allowed = latest.decision.allowedCloseKeys.includes(k);
            return (
              <label className="choice" key={k}>
                <input type="radio" name="chosen" value={k} checked={chosen === k} onChange={() => { setChosen(k); setTyped(""); }} />
                <span className="row"><code>{k}</code>{allowed ? <Badge tone="good">✓ matches the decision</Badge> : <Badge tone="warn">⚠ contradicts the decision</Badge>}</span>
              </label>
            );
          })}
        </fieldset>
        {dossier.loading && !d && <Loading />}
        {d && (
          <div className="small">
            <div className="row"><span className="muted">Flagsmith complete/ payload</span><code>{JSON.stringify(d.completePayload)}</code></div>
            <details>
              <summary>Gate 2 dossier</summary>
              <ul style={{ margin: "4px 0 0", paddingLeft: "1.2em" }}>{d.summary.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </details>
          </div>
        )}
        {requiresOverride && (
          <div className="field">
            <label htmlFor="ovr">Override reason (required, recorded in the approval and the audit log)</label>
            <textarea id="ovr" className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={`Why roll out ${chosen} when the rules say ${latest.decision.kind}?`} />
          </div>
        )}
        <div className="field">
          <label htmlFor="g2">Type <code>{chosen}</code> to confirm</label>
          <input id="g2" className={`input mono ${matches ? "ok" : ""}`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
        </div>
        <ApproverField approver={health?.approver} gates={health?.gates} />
        <ErrorBox error={close.error ?? dossier.error} />
        <div className="row">
          <button className={`btn ${requiresOverride ? "danger" : "primary"}`} type="submit" disabled={!matches || !reasonOk || close.busy || health?.gates === "cli-only"}>
            {close.busy ? "Closing…" : requiresOverride ? "Override and close" : "Approve and close"}
          </button>
          <span className="small muted">Latest decision: <DecisionBadge kind={latest.decision.kind} /></span>
        </div>
      </form>
    </div>
  );
}
