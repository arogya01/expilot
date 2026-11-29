import type { CleanupResult } from "@expilot/contracts";
import { parseUnifiedDiff } from "../patch.js";
import { Badge, Command } from "./ui.js";

export function DiffViewer({ patch }: { patch: string }) {
  const files = parseUnifiedDiff(patch);
  if (files.length === 0) return <p className="muted">The patch is empty: no experiment call sites needed changing.</p>;
  return (
    <div>
      {files.map((f) => (
        <details className="diff-file" key={f.path} open={files.length <= 4}>
          <summary>
            <span>{f.path}</span>
            {f.status !== "modified" && <Badge>{f.status}</Badge>}
            <span style={{ color: "var(--good)" }}>+{f.added}</span>
            <span style={{ color: "var(--bad)" }}>-{f.removed}</span>
          </summary>
          <div className="diff-body" tabIndex={0} aria-label={`Diff of ${f.path}`}>
            {f.hunks.map((h, i) => (
              <div key={i}>
                <div className="diff-hunk">{h.header}</div>
                {h.lines.map((l, j) => (
                  <div key={j} className={`diff-line ${l.kind}`}>
                    <span>{l.oldNo ?? ""}</span>
                    <span>{l.newNo ?? ""}</span>
                    <span aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>
                    <span>{l.text}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

export function CleanupView({ result, patch, commands }: { result: CleanupResult | null; patch: string | null; commands?: string[] }) {
  const text = result?.patch ?? patch;
  const cmds = commands ?? result?.applyCommands ?? [];
  return (
    <div className="stack">
      {result && (
        <div className="row">
          <Badge tone={result.validation.gitApplyCheck.ok ? "good" : "bad"}>{result.validation.gitApplyCheck.ok ? "✓" : "✕"} git apply --check</Badge>
          <Badge tone={result.validation.typecheck.skipped ? "" : result.validation.typecheck.ok ? "good" : "bad"}>
            {result.validation.typecheck.skipped ? "typecheck skipped" : result.validation.typecheck.ok ? "✓ patched repo typechecks" : "✕ typecheck failed"}
          </Badge>
          <Badge tone="info">keeps <code>{result.plan.chosenKey}</code></Badge>
          <Badge>{result.files.length} file{result.files.length === 1 ? "" : "s"}</Badge>
        </div>
      )}
      {result && result.warnings.length > 0 && (
        <div className="notice" role="note">
          <strong>Needs a human look:</strong>
          <ul style={{ margin: "4px 0 0", paddingLeft: "1.2em" }}>{result.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}
      {result && !result.validation.gitApplyCheck.ok && <pre className="error" style={{ whiteSpace: "pre-wrap" }}>{result.validation.gitApplyCheck.output}</pre>}
      {text === null ? <p className="muted">No patch has been generated yet.</p> : <DiffViewer patch={text} />}
      {result && result.plan.callSites.length > 0 && (
        <details>
          <summary>Call sites ({result.plan.callSites.length})</summary>
          <div className="scroll-x">
            <table>
              <thead><tr><th>Location</th><th>Kind</th><th>Action</th><th>Note</th></tr></thead>
              <tbody>
                {result.plan.callSites.map((c) => (
                  <tr key={`${c.file}:${c.line}`}><td><code>{c.file}:{c.line}</code></td><td>{c.kind}</td><td><Badge tone={c.action === "collapse" ? "good" : "warn"}>{c.action}</Badge></td><td>{c.note ?? ""}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {cmds.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <strong>ExPilot never applies the patch. To apply it yourself:</strong>
          {cmds.map((c) => <Command key={c} text={c} />)}
        </div>
      )}
    </div>
  );
}
