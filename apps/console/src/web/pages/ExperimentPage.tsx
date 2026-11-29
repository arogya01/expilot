import type { ExperimentView } from "@expilot/contracts";
import { api, type Health } from "../api.js";
import { useAsync } from "../hooks.js";
import { Badge, ErrorBox, Loading } from "../components/ui.js";
import { statusLabel } from "../plain.js";
import { PlanStep, RunStep, DecideStep } from "./Steps.js";

export interface TabProps {
  view: ExperimentView;
  reload: () => void;
  health: Health | undefined;
}

const STEPS = [
  ["plan", "Plan"],
  ["run", "Run"],
  ["decide", "Decide"],
] as const;

type StageId = (typeof STEPS)[number][0];

function resolveStage(tab: string | undefined, v: ExperimentView): StageId {
  if (tab === "plan" || tab === "prereg") return "plan";
  if (tab === "run" || tab === "launch") return "run";
  if (tab === "decide" || tab === "readout" || tab === "close" || tab === "cleanup" || tab === "audit") return "decide";
  if (v.state.lifecycle === "locked") return "plan";
  if (v.state.lifecycle === "closed") return "decide";
  return v.latestReadout?.decision.terminal ? "decide" : "run";
}

const stepIndex = (v: ExperimentView): number =>
  v.state.lifecycle === "locked" ? 0 : v.state.lifecycle === "launched" ? 1 : 3;

export function ExperimentPage({
  experimentKey,
  tab,
  health,
}: {
  experimentKey: string;
  tab: string | undefined;
  health: Health | undefined;
}) {
  const view = useAsync(() => api.get(experimentKey), [experimentKey]);
  if (view.error && !view.data) {
    return (
      <div className="stack" style={{ paddingTop: 22 }}>
        <a href="#/">← All experiments</a>
        <ErrorBox error={view.error} />
      </div>
    );
  }
  if (!view.data) {
    return (
      <div style={{ paddingTop: 22 }}>
        <Loading />
      </div>
    );
  }

  const v = view.data;
  const active = resolveStage(tab, v);
  const props: TabProps = { view: v, reload: view.reload, health };
  const status = statusLabel(v.state.lifecycle);
  const at = stepIndex(v);
  const href = (id: StageId) => `#/x/${encodeURIComponent(experimentKey)}/${id}`;

  return (
    <div>
      <div className="page-head">
        <a className="small" href="#/">← All experiments</a>
        <h1>{v.prereg.body.hypothesis}</h1>
        <div className="row">
          <Badge tone={status.tone}>{status.label}</Badge>
          <span className="small muted">
            Flag <code>{v.prereg.body.flagKey}</code>
          </span>
          {v.state.simulationRuns.length > 0 && <Badge tone="warn">Simulated traffic</Badge>}
        </div>
      </div>

      <nav className="steps" aria-label="Experiment stages">
        {STEPS.map(([id, label], i) => (
          <a
            key={id}
            className={`step-link ${i < at ? "done" : ""}`}
            href={href(id)}
            {...(id === active ? { "aria-current": "page" as const } : {})}
          >
            <span className="step-num" aria-hidden="true">
              {i < at ? "✓" : i + 1}
            </span>
            {label}
          </a>
        ))}
      </nav>

      {active === "plan" && <PlanStep {...props} />}
      {active === "run" && <RunStep {...props} />}
      {active === "decide" && <DecideStep {...props} />}
    </div>
  );
}
