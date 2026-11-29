import { useState } from "react";
import { api } from "../api.js";
import { useAction, useAsync } from "../hooks.js";
import { Card, Empty, ErrorBox, Loading } from "../components/ui.js";
import { CleanupView } from "../components/CleanupView.js";
import type { TabProps } from "./ExperimentPage.js";

export function CleanupTab({ view }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const keys = ["control", ...view.prereg.body.variations.map((v) => v.key)];
  const closed = view.state.lifecycle === "closed";
  const [chosen, setChosen] = useState(view.state.closed?.chosenKey ?? view.latestReadout?.decision.winner ?? "control");
  const saved = useAsync(() => (closed ? api.cleanupSaved(key) : Promise.resolve(null)), [key, closed]);
  const preview = useAction(api.cleanupPreview);

  if (view.state.repoRoot === null) {
    return <Card><Empty title="No repository attached">Plan the experiment with a repo path so ExPilot can generate a cleanup patch.</Empty></Card>;
  }
  return (
    <div className="stack">
      {closed ? (
        <Card title="Cleanup patch" hint={`Keeps ${view.state.closed?.chosenKey}`}>
          {saved.loading && !saved.data ? <Loading /> : saved.data ? <CleanupView result={saved.data.result} patch={saved.data.patch} /> : <ErrorBox error={saved.error} />}
        </Card>
      ) : (
        <>
          <Card title="Preview cleanup" hint="Generates cleanup.patch for the variation you pick and validates it in a temp copy. Nothing is applied and Flagsmith is not touched.">
            <div className="row">
              <label htmlFor="cc" className="small">Keep</label>
              <select id="cc" className="input" style={{ width: "auto" }} value={chosen} onChange={(e) => setChosen(e.target.value)}>
                {keys.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
              <button className="btn primary" type="button" disabled={preview.busy} onClick={() => void preview.run(key, chosen)}>{preview.busy ? "Generating…" : "Generate preview"}</button>
            </div>
            <div style={{ marginTop: 10 }}><ErrorBox error={preview.error} /></div>
          </Card>
          {preview.result && <Card title="Patch preview"><CleanupView result={preview.result} patch={null} /></Card>}
        </>
      )}
    </div>
  );
}
