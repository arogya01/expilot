import type { AuditEvent } from "@expilot/contracts";
import { api } from "../api.js";
import { useAsync } from "../hooks.js";
import { Badge, Card, ErrorBox, Loading } from "../components/ui.js";
import { formatTime, shortHash } from "../format.js";
import type { TabProps } from "./ExperimentPage.js";

const str = (v: unknown): string | null => (typeof v === "string" || typeof v === "number" ? String(v) : null);

export function summarize(e: AuditEvent): string {
  const d = e.data;
  switch (e.type) {
    case "flagsmith.call":
      return [str(d["method"]), str(d["path"]), d["status"] !== undefined && d["status"] !== null ? `-> ${str(d["status"])}` : null].filter(Boolean).join(" ");
    case "approval.granted":
    case "approval.rejected":
      return [str(d["action"]), str(d["approvedBy"]) ? `by ${str(d["approvedBy"])}` : null, str(d["channel"]) ? `via ${str(d["channel"])}` : null, str(d["reason"]) ? `(${str(d["reason"])})` : null].filter(Boolean).join(" ");
    case "override.used":
      return str(d["reason"]) ?? str(d["overrideReason"]) ?? "";
    case "decision.made":
      return str(d["kind"]) ?? "";
    default:
      return "";
  }
}

export function AuditTab({ view }: TabProps) {
  const key = view.prereg.body.experimentKey;
  const audit = useAsync(() => api.audit(key), [key, view.state.lifecycle, view.state.lastReadoutAt]);
  const v = audit.data?.verification;
  return (
    <div className="stack">
      <Card
        title="Audit log"
        hint="Append-only sha256 hash chain. Flagsmith's own audit endpoint returns nothing on OSS and Free plans, so ExPilot keeps its own."
        right={
          <>
            {v && (v.ok ? <Badge tone="good">✓ chain verified ({v.count} events)</Badge> : <Badge tone="bad">✕ chain broken at #{v.brokenAtSeq ?? "?"}</Badge>)}
            <button className="btn small" type="button" onClick={audit.reload} disabled={audit.loading}>Reload</button>
          </>
        }
      >
        {v && !v.ok && <div className="error" role="alert">{v.reason ?? "The audit log failed verification."}</div>}
        <ErrorBox error={audit.error} />
        {audit.loading && !audit.data && <Loading />}
        {audit.data && audit.data.events.length === 0 && <p className="muted">No events yet.</p>}
        {audit.data && audit.data.events.length > 0 && (
          <ol className="timeline">
            {audit.data.events.map((e) => (
              <li key={e.seq} className={e.actor}>
                <div className="row">
                  <strong>{e.type}</strong>
                  <Badge tone={e.actor === "human" ? "warn" : ""}>{e.actor}</Badge>
                  <span className="small muted">#{e.seq} · {formatTime(e.ts)}</span>
                </div>
                {summarize(e) && <div className="small">{summarize(e)}</div>}
                <div className="small muted mono">hash {shortHash(e.hash)} ← prev {shortHash(e.prevHash)}</div>
                <details>
                  <summary>Data</summary>
                  <pre>{JSON.stringify(e.data, null, 2)}</pre>
                </details>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
