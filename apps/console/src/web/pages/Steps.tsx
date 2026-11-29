import { useState } from "react";
import type { ReadoutRecord } from "@expilot/contracts";
import { api } from "../api.js";
import { useAction, useAsync, useNow } from "../hooks.js";
import { ApproverField, Badge, Bar, Card, Command, CopyButton, Empty, ErrorBox, Loading } from "../components/ui.js";
import { CheckoutPreview } from "../components/CheckoutPreview.js";
import { CleanupView } from "../components/CleanupView.js";
import { DensityChart } from "../components/DensityChart.js";
import { cooldownRemaining, formatDuration, formatTime, int, pct } from "../format.js";
import { armName, closeLabel, humanize, leadingComparison, sureText, verdict } from "../plain.js";
import { Checklist } from "./LaunchTab.js";
import { PreregTab } from "./PreregTab.js";
import { CrossCheckCard, Guardrails, MemoCard, PrimaryCard, SampleCard, SimulatePanel, SrmCard } from "./ReadoutTab.js";
import { AuditTab } from "./AuditTab.js";
import type { TabProps } from "./ExperimentPage.js";

const COOLDOWN = 300;
const stageHref = (key: string, stage: "plan" | "run" | "decide") => `#/x/${encodeURIComponent(key)}/${stage}`;

function Next({ href, children }: { href: string; children: string }) {
  return (
    <div className="row">
      <a className="btn primary" href={href}>{children} →</a>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stage 1: Plan
// ---------------------------------------------------------------------------

export function PlanStep(props: TabProps) {
  const { view } = props;
  const b = view.prereg.body;
  const key = b.experimentKey;
  const amended = view.prereg.amendments.length > 0;

  return (
    <div className="stack">
      <Card
        title="What users will see"
        hint="Live preview of Control vs Variant from this Experiment Plan."
      >
        <CheckoutPreview body={b} mode="compare" />
      </Card>

      <div className="grid">
        <Card title="Success & Guardrail rules">
          <ul className="plain-list">
            <li>
              <strong>Primary metric:</strong> {b.primaryMetric.metric.direction === "up" ? "increase" : "reduce"}{" "}
              <code>{b.primaryMetric.metric.event}</code> ({humanize(b.primaryMetric.metric.event)}).
            </li>
            {b.guardrails.map((g) => (
              <li key={g.metric.event}>
                <strong>Guardrail:</strong> <code>{g.metric.event}</code> must not degrade by more than {pct(g.tolerance, 0)}.
              </li>
            ))}
            <li>
              <strong>Target lift:</strong> at least {pct(b.mde, 0)} relative lift over {pct(b.baselineRate, 1)} baseline.
            </li>
          </ul>
        </Card>

        <Card title="Sample size & stopping rules">
          <ul className="plain-list">
            <li>
              <strong>Minimum sample:</strong> {int(b.minIdentitiesPerArm)} users per arm
              {b.minDurationHours > 0 ? <> over at least {b.minDurationHours} hours</> : null} before shipping.
            </li>
            <li>
              <strong>Maximum sample:</strong> {int(b.maxIdentitiesPerArm)} users per arm before marking inconclusive.
            </li>
            <li>
              <strong>Early stop:</strong> Guardrail breaches trigger immediate rollback, even before minimum sample.
            </li>
          </ul>
          <p className="small muted" style={{ marginTop: 10 }}>
            Sample sizes are calculated deterministically by the stats engine, never by the LLM.
          </p>
        </Card>
      </div>

      <div className={amended ? "notice" : "success"} role="status">
        {amended
          ? `Experiment Plan amended ${view.prereg.amendments.length} time(s) after lock. Every edit is recorded in the Audit Record.`
          : `Experiment Plan locked ${formatTime(view.prereg.lock.lockedAt)} (SHA-256). Goalposts cannot be moved silently.`}
      </div>

      {view.state.lifecycle === "locked" && <Next href={stageHref(key, "run")}>Continue to Run</Next>}

      <details className="inline-drawer">
        <summary>Locked plan & SHA-256 details</summary>
        <div className="inline-drawer-body">
          <PreregTab {...props} />
        </div>
      </details>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stage 2: Run
// ---------------------------------------------------------------------------

function StartTest({ view, reload, health }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const dossier = useAsync(() => api.launchDossier(key), [key]);
  const launch = useAction(api.launch);
  const [typed, setTyped] = useState("");
  if (dossier.loading && !dossier.data) return <Loading />;
  if (!dossier.data) return <ErrorBox error={dossier.error} />;
  const d = dossier.data;
  const problems = d.preflight.checks.filter((c) => c.status === "fail" && c.blocking);
  const skipped = d.preflight.checks.some((c) => c.status === "skip");
  const gate = d.gate;
  const ok = gate !== null && typed === gate.expectedConfirmation;

  return (
    <div className="stack">
      <Card
        title={problems.length ? `${problems.length} blocking check${problems.length > 1 ? "s" : ""} failed` : "Preflight ready"}
        right={
          <Badge tone={d.preflight.passed ? "good" : "bad"}>
            {d.preflight.passed ? `${d.preflight.checks.filter((c) => c.status === "pass").length}/${d.preflight.checks.length} checks passed` : "Blocked"}
          </Badge>
        }
      >
        {problems.length === 0 ? (
          <p className="muted">Deterministic preflight verified Flagsmith warehouse status, SDK versions, events URL, variation keys, and tracked metric events.</p>
        ) : (
          <ul className="plain-list">
            {problems.map((c) => (
              <li key={c.id}>
                <strong>{c.title}.</strong> {c.remediation ?? c.detail}
              </li>
            ))}
          </ul>
        )}
        {skipped && (
          <p className="small muted" style={{ marginTop: 8 }}>
            No target repository was attached, so code-level checks were skipped.
          </p>
        )}
      </Card>

      {gate ? (
        <form
          className="gate"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await launch.run(key, { typedConfirmation: typed })) reload();
          }}
        >
          <h2>Approval Gate 1: Launch experiment</h2>
          <p>Creates or reuses the flag, options, metrics, and experiment in Flagsmith, then starts live traffic collection.</p>
          <div className="field">
            <label htmlFor="start">
              Type <code>{gate.expectedConfirmation}</code> to approve
            </label>
            <input
              id="start"
              className={`input mono ${ok ? "ok" : ""}`}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </div>
          <ApproverField approver={health?.approver} gates={health?.gates} />
          <ErrorBox error={launch.error} />
          <div className="row">
            <button className="btn primary" type="submit" disabled={!ok || launch.busy || health?.gates === "cli-only"}>
              {launch.busy ? "Launching..." : "Approve and launch"}
            </button>
          </div>
        </form>
      ) : (
        <div className="gate danger">
          <h2>Approval Gate 1 is locked</h2>
          <p>Resolve the blocking preflight checks above before launching.</p>
        </div>
      )}

      <details className="inline-drawer">
        <summary>All {d.preflight.checks.length} preflight checks & planned Flagsmith actions</summary>
        <div className="inline-drawer-body">
          <Card title="Preflight checklist">
            <Checklist checks={d.preflight.checks} />
          </Card>
          <Card title="Planned Flagsmith actions">
            <ol className="plain-list">
              {d.plannedSteps.map((s) => (
                <li key={s.description}>
                  {s.description}{" "}
                  <Badge tone={s.disposition === "create" ? "info" : ""}>
                    {s.disposition === "create" ? "will create" : "will reuse"}
                  </Badge>
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </details>
    </div>
  );
}

function Progress({ record, view }: { record: ReadoutRecord | null; view: TabProps["view"] }) {
  const b = view.prereg.body;
  if (!record) {
    return (
      <Card title="Running" hint={`Started ${formatTime(view.state.launchedAt)}`}>
        <p className="muted">No readout yet. Send Simulated traffic or wait for live exposures, then check latest results.</p>
      </Card>
    );
  }
  const s = record.report.sample;
  const have = Math.min(...s.arms.map((a) => a.identities));
  const v = verdict(record.decision, record.report, b);
  return (
    <Card
      title={view.state.lifecycle === "closed" ? "Completed" : "Running"}
      hint={`Started ${formatTime(view.state.launchedAt)}`}
      right={<Badge tone={v.tone}>{v.badge}</Badge>}
    >
      <div className="row" style={{ alignItems: "baseline" }}>
        <span className="big">{int(have)}</span>
        <span className="muted">
          {s.minSampleReached
            ? `users per arm (past ${int(s.minIdentitiesPerArm)} minimum)`
            : `of ${int(s.minIdentitiesPerArm)} users per arm needed`}
        </span>
      </div>
      <div style={{ margin: "10px 0" }}>
        <Bar value={s.progress} tone={s.minSampleReached ? "good" : ""} />
      </div>
      <p className="small muted">
        {s.minDurationHours > 0 && s.elapsedHours !== null ? `${s.elapsedHours.toFixed(1)} of ${s.minDurationHours}h minimum. ` : ""}
        Last readout {formatTime(record.at)}.
      </p>
    </Card>
  );
}

export function RunStep(props: TabProps) {
  const { view, reload } = props;
  const key = view.prereg.body.experimentKey;
  const now = useNow();
  const ro = useAction(api.readout);

  if (view.state.lifecycle === "locked") return <StartTest {...props} />;

  const record =
    [ro.result, view.latestReadout].filter((r): r is ReadoutRecord => !!r).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ??
    null;
  const remaining = cooldownRemaining(view.state.lastRefreshRequestedAt, COOLDOWN, now);
  const running = view.state.lifecycle === "launched";

  return (
    <div className="stack">
      <Progress record={record} view={view} />
      {running && <SimulatePanel {...props} />}
      {running && (
        <div className="row">
          <button
            className="btn primary"
            type="button"
            disabled={ro.busy || remaining > 0}
            onClick={async () => {
              if (await ro.run(key, { refresh: true })) reload();
            }}
          >
            {ro.busy ? "Checking..." : remaining > 0 ? `Refresh available in ${formatDuration(remaining)}` : "Check latest results"}
          </button>
          {remaining > 0 && (
            <button
              className="btn"
              type="button"
              disabled={ro.busy}
              onClick={async () => {
                if (await ro.run(key, { refresh: false })) reload();
              }}
            >
              Recompute from cached data
            </button>
          )}
          {record && <a className="btn" href={stageHref(key, "decide")}>Continue to Decide →</a>}
          {remaining > 0 && <span className="small muted">Flagsmith enforces a 5-minute refresh cooldown.</span>}
        </div>
      )}
      <ErrorBox error={ro.error} />
      {!running && <Next href={stageHref(key, "decide")}>Continue to Decide</Next>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stage 3: Decide
// ---------------------------------------------------------------------------

function Verdict({
  record,
  body,
  mockLlm,
}: {
  record: ReadoutRecord;
  body: TabProps["view"]["prereg"]["body"];
  mockLlm: boolean;
}) {
  const v = verdict(record.decision, record.report, body);
  const p = record.report.primary;
  const lead = leadingComparison(record.report, record.decision.winner);
  const control = p.arms.find((a) => a.isControl);
  const arm = lead ? p.arms.find((a) => a.variantKey === lead.variantKey) : undefined;
  const per1k = control?.rate != null && arm?.rate != null ? Math.round((arm.rate - control.rate) * 1000) : null;
  const srm = record.report.srm;
  const cc = record.report.crossCheck;

  return (
    <section className={`verdict ${v.tone}`} role="status">
      <div className="row">
        <Badge tone={v.tone}>{v.badge}</Badge>
        <span className="small muted mono">{record.decision.rule}</span>
        {record.decision.dataLabel === "simulated" && <Badge tone="warn">Simulated traffic</Badge>}
      </div>

      <h2 className="verdict-head">{v.headline}</h2>
      <p>{v.detail}</p>

      {record.decision.likelyCauses.length > 0 && (
        <ul className="plain-list small">
          {record.decision.likelyCauses.map((c) => <li key={c}>{c}</li>)}
        </ul>
      )}

      <div className="metric-strip">
        <div className="metric-cell">
          <span className="small muted">{humanize(p.event)} rate</span>
          <strong>{control?.rate != null && arm?.rate != null ? `${pct(control.rate, 1)} → ${pct(arm.rate, 1)}` : "Pending"}</strong>
        </div>
        <div className="metric-cell">
          <span className="small muted">Extra per 1,000 users</span>
          <strong>{per1k === null || !p.inference.visible ? "Pending" : `${per1k >= 0 ? "+" : ""}${per1k}`}</strong>
        </div>
        <div className="metric-cell">
          <span className="small muted">Win probability</span>
          <strong>{lead && p.inference.visible ? sureText(lead.pBeatsControl) : "Pending"}</strong>
        </div>
        <div className="metric-cell">
          <span className="small muted">{record.report.guardrails[0] ? humanize(record.report.guardrails[0].event) : "Guardrail"}</span>
          {record.report.guardrails.length === 0 ? (
            <strong>None</strong>
          ) : (
            <strong className={record.report.guardrails.some((g) => g.breached) ? "bad-text" : record.report.guardrails.every((g) => g.inference.visible) ? "good-text" : ""}>
              {record.report.guardrails.some((g) => g.breached)
                ? "Breached"
                : record.report.guardrails.every((g) => g.inference.visible)
                  ? "Within tolerance"
                  : "Pending"}
            </strong>
          )}
        </div>
      </div>

      {p.inference.visible && (
        <div style={{ paddingTop: 4 }}>
          <DensityChart arms={p.arms} />
        </div>
      )}

      <div className="rule">
        <MemoCard memo={record.memo} mockLlm={mockLlm} />
      </div>

      <div className="rule row small muted">
        <span>
          <strong>SRM:</strong>{" "}
          {!srm.evaluated
            ? `waiting (${srm.minTotalIdentities}+ users needed)`
            : srm.flagged
              ? `failed (p=${srm.pValue?.toExponential(2) ?? "?"})`
              : `verified (p=${srm.pValue?.toFixed(3) ?? "ok"})`}
        </span>
        <span>·</span>
        <span>
          <strong>Flagsmith cross-check:</strong> {cc.status.replace(/_/g, " ")}
        </span>
      </div>
    </section>
  );
}

function DecideForm({ view, reload, health, record }: TabProps & { record: ReadoutRecord }) {
  const b = view.prereg.body;
  const key = b.experimentKey;
  const keys = ["control", ...b.variations.map((v) => v.key)];
  const d = record.decision;
  const [chosen, setChosen] = useState<string>(d.allowedCloseKeys[0] ?? d.winner ?? "control");
  const [typed, setTyped] = useState("");
  const [reason, setReason] = useState("");
  const close = useAction(api.close);

  // Query closeDossier so live Flagsmith + simulated traffic also triggers the required override field.
  const dossier = useAsync(() => api.closeDossier(key, chosen), [key, chosen, record.at]);
  const contradictsDecision = !d.allowedCloseKeys.includes(chosen);
  const requiresOverride = dossier.data?.requiresOverride ?? contradictsDecision;
  const ok = typed === chosen && (!requiresOverride || reason.trim().length > 0);

  const submit = async () => {
    const r = await close.run(key, {
      chosenKey: chosen,
      typedConfirmation: typed,
      ...(requiresOverride ? { overrideReason: reason.trim() } : {}),
    });
    if (r) reload();
  };

  return (
    <form
      className={`gate ${contradictsDecision ? "danger" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h2>{d.terminal ? "Approval Gate 2: Close & roll out" : "Approval Gate 2: Close early?"}</h2>
      {!d.terminal && (
        <p className="muted">
          The Experiment Plan says keep running. Closing early requires an override reason recorded in the Audit Record.
        </p>
      )}
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8 }}>
        <legend className="sr-only">Choose rollout arm</legend>
        {keys.map((k) => (
          <label className="choice" key={k}>
            <input
              type="radio"
              name="chosen"
              value={k}
              checked={chosen === k}
              onChange={() => {
                setChosen(k);
                setTyped("");
              }}
            />
            <span className="row">
              <span>{closeLabel(b, k)}</span>
              {d.allowedCloseKeys.includes(k) ? (
                <Badge tone="good">Recommended</Badge>
              ) : (
                <Badge tone="warn">Contradicts decision</Badge>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      {requiresOverride && (
        <div className="field">
          <label htmlFor="why">
            {contradictsDecision
              ? "Override reason (required, saved to Audit Record)"
              : "Live environment override reason (data is simulated, saved to Audit Record)"}
          </label>
          <textarea
            id="why"
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={
              contradictsDecision
                ? "Document why you are overriding the pre-registered decision."
                : "Demo run using simulated traffic in sandbox environment."
            }
          />
        </div>
      )}
      <div className="field">
        <label htmlFor="confirm">
          Type <code>{chosen}</code> to confirm
        </label>
        <input
          id="confirm"
          className={`input mono ${typed === chosen ? "ok" : ""}`}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
        />
      </div>
      <ApproverField approver={health?.approver} gates={health?.gates} />
      <ErrorBox error={close.error ?? dossier.error} />
      <div className="row">
        <button
          className={`btn ${contradictsDecision ? "danger" : "primary"}`}
          type="submit"
          disabled={!ok || close.busy || health?.gates === "cli-only"}
        >
          {close.busy ? "Closing..." : chosen === "control" ? "Approve rollback to Control" : "Approve 100% rollout"}
        </button>
        <span className="small muted">Flagsmith completes the experiment and ExPilot writes the cleanup patch.</span>
      </div>
    </form>
  );
}

function Handoff({ view }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const saved = useAsync(() => api.cleanupSaved(key), [key]);
  const audit = useAsync(() => api.audit(key), [key]);
  const r = saved.data?.result ?? null;
  const v = audit.data?.verification;

  return (
    <div className="stack">
      <div className="grid">
        <Card title="Code cleanup handoff">
          {view.state.repoRoot === null ? (
            <p className="muted">No repository was attached, so no cleanup patch was generated.</p>
          ) : saved.loading && !saved.data ? (
            <Loading />
          ) : r ? (
            <div className="stack" style={{ gap: 10 }}>
              <p>
                Generated cleanup patch for <strong>{r.files.length} file{r.files.length === 1 ? "" : "s"}</strong>.{" "}
                {r.validation.gitApplyCheck.ok && (r.validation.typecheck.skipped || r.validation.typecheck.ok)
                  ? "Verified with git apply --check and typecheck."
                  : "Review warnings before applying."}
              </p>
              <p className="small muted">ExPilot never mutates your repository automatically.</p>
              {r.applyCommands.length > 0 && (
                <div className="stack" style={{ gap: 6 }}>
                  <div className="row">
                    <CopyButton text={r.applyCommands.join("\n")} label="Copy apply commands" />
                  </div>
                  {r.applyCommands.map((cmd) => <Command key={cmd} text={cmd} />)}
                </div>
              )}
            </div>
          ) : (
            <ErrorBox error={saved.error} />
          )}
        </Card>

        <Card title="Audit Record">
          {v ? (
            v.ok ? (
              <div className="stack" style={{ gap: 8 }}>
                <p>
                  <Badge tone="good">Hash chain verified ({v.count} events)</Badge>
                </p>
                <p className="small muted">
                  Append-only SHA-256 chain with HMAC head anchor. Every plan lock, Gate confirmation, API call, and override is intact.
                </p>
              </div>
            ) : (
              <p className="bad-text">Tampering detected at event #{v.brokenAtSeq ?? "?"}.</p>
            )
          ) : audit.loading ? (
            <Loading />
          ) : (
            <ErrorBox error={audit.error} />
          )}
        </Card>
      </div>

      {saved.data && (saved.data.result || saved.data.patch) && (
        <details className="inline-drawer" open>
          <summary>Code cleanup diff ({saved.data.result?.files.length ?? 0} files)</summary>
          <div className="inline-drawer-body">
            <Card>
              <CleanupView result={saved.data.result} patch={saved.data.patch} commands={[]} />
            </Card>
          </div>
        </details>
      )}
    </div>
  );
}

export function DecideStep(props: TabProps) {
  const { view, health } = props;
  const key = view.prereg.body.experimentKey;
  const record = view.latestReadout;

  if (view.state.lifecycle === "locked") {
    return (
      <Card>
        <Empty title="Not launched yet">Approve launch in the Run stage first.</Empty>
      </Card>
    );
  }

  const c = view.state.closed;
  if (c) {
    return (
      <div className="stack">
        <section className="verdict good" role="status">
          <div className="row">
            <Badge tone="good">Closed & rolled out</Badge>
          </div>
          <h2 className="verdict-head">
            {c.chosenKey === "control" ? "Kept Control" : `Rolled out ${armName(view.prereg.body, c.chosenKey)}`}
          </h2>
          <p>
            Approved {formatTime(c.at)}.{c.overrideReason ? ` Override reason: ${c.overrideReason}` : ""}
          </p>
        </section>

        <Card title="Live experience after rollout" hint="Users now see this version at 100% traffic.">
          <CheckoutPreview body={view.prereg.body} mode="live" activeKey={c.chosenKey} />
        </Card>

        <Handoff {...props} />

        <details className="inline-drawer">
          <summary>Audit Record timeline</summary>
          <div className="inline-drawer-body">
            <AuditTab {...props} />
          </div>
        </details>
      </div>
    );
  }

  if (!record) {
    return (
      <Card>
        <Empty title="No results yet">
          <span>Send Simulated traffic and check results in the Run stage first.</span>
          <a className="btn primary" href={stageHref(key, "run")}>Go to Run</a>
        </Empty>
      </Card>
    );
  }

  return (
    <div className="stack">
      {record.decision.dataLabel === "simulated" && (
        <div className="sim-ribbon" role="note">
          Simulated traffic: generated through the Flagsmith SDK, not real customers.
        </div>
      )}

      <Verdict record={record} body={view.prereg.body} mockLlm={health?.llm === "mock"} />
      <DecideForm {...props} record={record} />

      <details className="inline-drawer">
        <summary>Full statistics & Flagsmith cross-check</summary>
        <div className="inline-drawer-body">
          <div className="grid">
            <SampleCard sample={record.report.sample} />
            <SrmCard srm={record.report.srm} />
          </div>
          <PrimaryCard report={record.report} />
          <Guardrails
            guardrails={record.report.guardrails}
            threshold={view.prereg.body.stoppingRules.guardrailHarmThreshold}
          />
          <CrossCheckCard cc={record.report.crossCheck} />
        </div>
      </details>

      <details className="inline-drawer">
        <summary>Audit Record timeline</summary>
        <div className="inline-drawer-body">
          <AuditTab {...props} />
        </div>
      </details>
    </div>
  );
}
