import type { Decision, ExperimentView, StatsReport } from "@expilot/contracts";
import type { Tone } from "./components/ui.js";

type Body = ExperimentView["prereg"]["body"];

/** A flag value as a person would read it: `{type, value}` and plain strings both become the string. */
export function valueText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "value" in v) return String((v as { value: unknown }).value);
  return JSON.stringify(v);
}

/** `checkout_completed` reads as "checkout completed". */
export const humanize = (event: string): string => event.replace(/[_.-]+/g, " ").trim();

/** The name a human recognises for an arm: Control ("Buy now"), or the Variant copy. */
export function armName(body: Body, key: string): string {
  if (key === "control") return `Control (“${valueText(body.control.value)}”)`;
  const v = body.variations.find((x) => x.key === key);
  return v ? `“${valueText(v.value)}”` : key;
}

export function statusLabel(lifecycle: ExperimentView["state"]["lifecycle"]): { label: string; tone: Tone } {
  if (lifecycle === "locked") return { label: "Planned", tone: "info" };
  if (lifecycle === "launched") return { label: "Running", tone: "good" };
  return { label: "Closed", tone: "" };
}

export interface Verdict {
  tone: Tone;
  badge: string;
  headline: string;
  detail: string;
}

/** A probability as a person reads it. Never rounds up to a certainty the numbers don't support. */
export const sureText = (x: number): string => (x >= 0.999 ? "over 99.9%" : `${(x * 100).toFixed(1)}%`);

/** The best treatment by P(beats control): the winner when there is one, else the strongest contender. */
export function leadingComparison(report: StatsReport, winner: string | null) {
  const cs = report.primary.comparisons;
  return cs.find((c) => c.variantKey === winner) ?? [...cs].sort((a, b) => b.pBeatsControl - a.pBeatsControl)[0] ?? null;
}

/**
 * Plain-language reading of a decision. It only rephrases what the rules already decided and the numbers already
 * computed; it never decides anything itself.
 */
export function verdict(decision: Decision, report: StatsReport, body: Body): Verdict {
  const s = report.sample;
  const lead = leadingComparison(report, decision.winner);
  switch (decision.rule) {
    case "PRIMARY_WIN": {
      const sure = lead ? `${sureText(lead.pBeatsControl)} sure it beats Control.` : "";
      const guard = body.guardrails.length ? " All guardrails stayed within tolerance." : "";
      return { tone: "good", badge: "Ready to ship", headline: `${armName(body, decision.winner ?? "")} wins`, detail: `${sure}${guard}`.trim() };
    }
    case "GUARDRAIL_HARM": {
      const g = report.guardrails.find((x) => x.breached);
      const bad = g?.comparisons.find((c) => c.breached);
      const who = bad ? armName(body, bad.variantKey) : "Variant";
      return {
        tone: "bad",
        badge: "Roll back",
        headline: `${who} breached guardrail ${g ? humanize(g.event) : ""}`.trim(),
        detail: "The Experiment Plan sets a strict guardrail limit, so the rules force a rollback to Control even early.",
      };
    }
    case "SRM_FAILED":
      return {
        tone: "invalid",
        badge: "Invalid split",
        headline: "Traffic split is broken (SRM)",
        detail: "Observed users do not match the planned traffic split, so results cannot be trusted. Fix the flag setup first.",
      };
    case "BELOW_MIN_SAMPLE": {
      const have = Math.min(...s.arms.map((a) => a.identities));
      return {
        tone: "info",
        badge: "Too early",
        headline: "Too early to call",
        detail: `${have.toLocaleString("en-US")} of ${s.minIdentitiesPerArm.toLocaleString("en-US")} users per arm so far. Shipping now would inflate false wins.`,
      };
    }
    case "BELOW_MIN_DURATION":
      return {
        tone: "info",
        badge: "Too early",
        headline: "Needs to run longer",
        detail: `The Experiment Plan requires at least ${s.minDurationHours} hours${s.elapsedHours === null ? "" : ` (${s.elapsedHours.toFixed(1)} hours elapsed)`}.`,
      };
    case "NO_WINNER_YET":
      return {
        tone: "info",
        badge: "Keep running",
        headline: "No clear winner yet",
        detail: `Minimum sample reached, but neither arm clears the threshold. Continues up to ${s.maxIdentitiesPerArm.toLocaleString("en-US")} users per arm.`,
      };
    case "STALE_RESULTS":
      return { tone: "info", badge: "Waiting", headline: "Waiting for fresh results", detail: "Flagsmith is still recalculating. Check again in a few minutes." };
    case "MAX_SAMPLE_NO_WINNER":
      return {
        tone: "warn",
        badge: "Inconclusive",
        headline: "Reached max sample without a winner",
        detail: "Keep Control: the Variant did not clear the pre-registered threshold.",
      };
  }
}

/** What the decide choice label says. */
export function closeLabel(body: Body, key: string): string {
  return key === "control" ? `Keep Control (“${valueText(body.control.value)}”)` : `Roll out ${armName(body, key)} to 100%`;
}
