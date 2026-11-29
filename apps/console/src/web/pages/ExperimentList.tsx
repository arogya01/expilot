import { useState } from "react";
import { api, type Health } from "../api.js";
import { useAction, useAsync, navigate } from "../hooks.js";
import { Badge, Card, Empty, ErrorBox, Loading } from "../components/ui.js";
import { formatTime } from "../format.js";
import { statusLabel, verdict } from "../plain.js";

function NewExperiment({
  demo,
  demoRepo,
  onCreated,
}: {
  demo: string | null;
  demoRepo: string | null;
  onCreated: (key: string) => void;
}) {
  const [hypothesis, setHypothesis] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [demoSmall, setDemoSmall] = useState(false);
  const plan = useAction(api.plan);

  const submit = async () => {
    const r = await plan.run({
      hypothesis,
      ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
      ...(demoSmall ? { preset: "demo-small" as const } : {}),
    });
    if (r) onCreated(r.prereg.body.experimentKey);
  };

  return (
    <Card
      title="Draft an Experiment Plan"
      hint="Describe the change and target outcome. ExPilot generates a SHA-256-locked plan with code-computed sample sizes."
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <label htmlFor="hyp">Hypothesis</label>
          <textarea
            id="hyp"
            className="input"
            value={hypothesis}
            onChange={(e) => {
              const next = e.target.value;
              setHypothesis(next);
              if (demo && next !== demo) setDemoSmall(false);
            }}
            placeholder="Changing the checkout CTA from 'Buy now' to 'Complete secure checkout' increases completed checkouts without increasing refund requests."
          />
        </div>
        <div className="field">
          <label htmlFor="repo">Target repository path (optional)</label>
          <input
            id="repo"
            className="input mono"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="demo/checkout-app"
            autoComplete="off"
            aria-describedby="repoh"
          />
          <span id="repoh" className="small muted">
            Read-only scan for preflight checks and post-close cleanup patch generation.
          </span>
        </div>
        {demoSmall && (
          <div className="notice" role="status">
            Fast demo sizing active: 121 users per arm, no minimum duration, so a single simulated batch can decide.
          </div>
        )}
        <ErrorBox error={plan.error} />
        <div className="row">
          <button className="btn primary" type="submit" disabled={plan.busy || hypothesis.trim().length < 10}>
            {plan.busy ? "Drafting plan..." : "Draft Experiment Plan"}
          </button>
          {demo && (
            <button
              className="btn"
              type="button"
              onClick={() => {
                setHypothesis(demo);
                if (demoRepo) setRepoPath(demoRepo);
                setDemoSmall(true);
              }}
            >
              Try checkout demo
            </button>
          )}
        </div>
      </form>
    </Card>
  );
}

export function ExperimentList({ health }: { health: Health | undefined }) {
  const list = useAsync(() => api.list(), []);
  return (
    <div className="stack" style={{ paddingTop: 22 }}>
      <div className="page-head" style={{ padding: 0 }}>
        <h1>Experiments</h1>
        <p className="hypothesis">
          Lock the rules before launch, read Flagsmith results honestly, and close the loop only when a human confirms at the Approval Gate.
        </p>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data && <Loading />}
      {list.data && list.data.length === 0 && (
        <Card>
          <Empty title="No experiments yet">
            <span>Enter a hypothesis below, or click Try checkout demo for an instant walkthrough.</span>
          </Empty>
        </Card>
      )}
      {list.data && list.data.length > 0 && (
        <div className="exp-list">
          {list.data.map((v) => {
            const b = v.prereg.body;
            const st = statusLabel(v.state.lifecycle);
            const vd = v.latestReadout && v.state.lifecycle !== "closed" ? verdict(v.latestReadout.decision, v.latestReadout.report, b) : null;
            return (
              <a key={b.experimentKey} className="exp-item" href={`#/x/${encodeURIComponent(b.experimentKey)}`}>
                <div>
                  <strong>{b.hypothesis}</strong>
                </div>
                <div className="row">
                  <Badge tone={st.tone}>{st.label}</Badge>
                  {vd && <Badge tone={vd.tone}>{vd.badge}</Badge>}
                  {(v.latestReadout?.decision.dataLabel === "simulated" || v.state.simulationRuns.length > 0) && (
                    <Badge tone="warn">Simulated traffic</Badge>
                  )}
                  {v.prereg.amendments.length > 0 && <Badge tone="warn">Plan amended</Badge>}
                  <span className="small muted">
                    Flag <code>{b.flagKey}</code>
                  </span>
                  <span className="spacer" />
                  <span className="small muted">Planned {formatTime(v.prereg.lock.lockedAt)}</span>
                </div>
              </a>
            );
          })}
        </div>
      )}
      <NewExperiment
        demo={health?.demoHypothesis ?? null}
        demoRepo={health?.demoRepo ?? null}
        onCreated={(key) => navigate("x", key, "plan")}
      />
    </div>
  );
}
