import { useState, type ReactNode } from "react";
import type { Decision, DecisionKind } from "@expilot/contracts";
import { ApiError } from "../api.js";

export type Tone = "good" | "bad" | "warn" | "info" | "invalid" | "accent" | "";

/** Flat typographic semantic label with a status dot (no capsule pill clutter). */
export function Badge({ tone = "", children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`status-text ${tone}`} title={title}>
      <span className="status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function Card({ title, hint, right, children, className = "" }: { title?: ReactNode; hint?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || right) && (
        <header>
          {title && <h2>{title}</h2>}
          {hint && <span className="hint">{hint}</span>}
          <span className="spacer" />
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

export function ErrorBox({ error }: { error: Error | undefined }) {
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : null;
  return (
    <div className="error" role="alert">
      {code && <strong>{code}: </strong>}
      {error.message}
    </div>
  );
}

export function Loading() {
  return <div className="skeleton" aria-busy="true" aria-label="Loading" />;
}

export function Bar({ value, marker, tone = "" }: { value: number; marker?: number; tone?: "good" | "bad" | "" }) {
  const w = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className={`bar ${tone}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(w)}>
      <i style={{ width: `${w}%` }} />
      {marker !== undefined && <b style={{ left: `${Math.max(0, Math.min(1, marker)) * 100}%` }} />}
    </div>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn small"
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          () => undefined,
        );
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

export function Command({ text }: { text: string }) {
  return (
    <div className="cmd">
      <code>{text}</code>
      <CopyButton text={text} />
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export const DECISION_META: Record<DecisionKind, { glyph: string; label: string; tone: Tone }> = {
  SHIP: { glyph: "✓", label: "Ship", tone: "good" },
  ROLL_BACK: { glyph: "↩", label: "Roll back", tone: "bad" },
  INVALID: { glyph: "⚠", label: "Invalid", tone: "invalid" },
  KEEP_RUNNING: { glyph: "…", label: "Keep running", tone: "info" },
  INCONCLUSIVE: { glyph: "≈", label: "Inconclusive", tone: "warn" },
};

export function DecisionBadge({ kind }: { kind: DecisionKind }) {
  const m = DECISION_META[kind];
  return (
    <Badge tone={m.tone}>
      {m.label}
    </Badge>
  );
}

export function DecisionBanner({ decision }: { decision: Decision }) {
  const m = DECISION_META[decision.kind];
  return (
    <div className={`banner ${decision.kind}`} role="status">
      <div className="kind">
        <span aria-hidden="true">{m.glyph}</span>
        <span>
          {m.label}
          {decision.kind === "SHIP" && decision.winner ? `: ${decision.winner}` : ""}
        </span>
        <span className="small muted mono">{decision.rule}</span>
        {decision.dataLabel === "simulated" && <Badge tone="warn">Simulated traffic</Badge>}
      </div>
      <div className="body">
        <ul>
          {decision.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {decision.peekingWarning && (
          <p style={{ marginTop: 8 }}>
            <strong>Peeking warning:</strong> minimum sample or duration has not been reached, so early results are noisy.
          </p>
        )}
        {decision.likelyCauses.length > 0 && (
          <details open style={{ marginTop: 8 }}>
            <summary>Likely causes</summary>
            <ul>
              {decision.likelyCauses.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </details>
        )}
        <p className="small muted" style={{ marginTop: 8 }}>
          Allowed to close with: {decision.allowedCloseKeys.length ? decision.allowedCloseKeys.map((k) => <code key={k}>{k}</code>).reduce<ReactNode[]>((a, c, i) => (i ? [...a, " ", c] : [c]), []) : "nothing yet (not terminal)"}
        </p>
      </div>
    </div>
  );
}

/** The approver is the server's identity (the OS user running the console), never typed by the page. */
export function ApproverField({ approver, gates }: { approver: string | undefined; gates: "console" | "cli-only" | undefined }) {
  return (
    <p className="small muted">
      {gates === "cli-only"
        ? "This console is read-only for gates: approve at a terminal with expilot launch / close."
        : `Approving as ${approver ?? "the console user"} (the OS user running this console).`}
    </p>
  );
}
