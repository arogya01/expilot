import { MemoSchema, type ArmPosterior, type Decision, type DecisionKind, type Memo, type PreregBody, type StatsReport } from "@expilot/contracts";

/** Percent with fixed decimals from a fraction: 0.1234 -> "12.3%". Passes the grounding validator by construction. */
export function pct(fraction: number, decimals = 1): string {
  return `${(fraction * 100).toFixed(decimals)}%`;
}

/** A decimal without exponent notation (the grounding number extractor does not read "1e-7"). */
export function plainNumber(x: number): string {
  if (x === 0) return "0";
  const s = String(x);
  if (!/e/i.test(s)) return s;
  return x.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

export const KIND_TOKENS: readonly DecisionKind[] = ["INVALID", "ROLL_BACK", "KEEP_RUNNING", "SHIP", "INCONCLUSIVE"];

function armLine(a: ArmPosterior): string {
  const rate = a.rate === null ? "no rate yet" : pct(a.rate);
  return `${a.variantKey}: ${rate} (${a.conversions} of ${a.identities} identities)`;
}

function recommendation(prereg: PreregBody, decision: Decision): string {
  switch (decision.kind) {
    case "SHIP":
      return `SHIP ${decision.winner ?? ""}: roll it out at the human closing gate with the typed confirmation. Control stays the safe alternative.`.replace("  ", " ");
    case "ROLL_BACK":
      return "ROLL_BACK: keep control. A guardrail breached its pre-registered harm threshold.";
    case "INVALID":
      return "INVALID: do not ship anything from this data. The sample ratio check failed, so the readout cannot be trusted until the cause is found.";
    case "INCONCLUSIVE":
      return `INCONCLUSIVE: keep control. No variant reached the pre-registered win threshold of ${pct(prereg.winThreshold)} before the maximum sample.`;
    case "KEEP_RUNNING":
      return "KEEP_RUNNING: do not decide on this data. The pre-registered stopping rules are not met yet.";
  }
}

/**
 * Deterministic memo built only from the computed stats and the decision. Used when the LLM is off, fails,
 * contradicts the decision, or invents a number. Passes the grounding validator by construction (tested).
 */
export function templateMemo(input: { prereg: PreregBody; report: StatsReport; decision: Decision; now: Date }): Memo {
  const { prereg, report, decision } = input;
  const p = report.primary;
  const simulated = report.dataLabel === "simulated";

  const headline = `${decision.kind}${decision.winner ? ` ${decision.winner}` : ""} for ${prereg.experimentKey}${simulated ? " (simulated data)" : ""}`;

  const summary: string[] = [
    `Primary metric "${p.metricName}" (event ${p.event}, direction ${p.direction}) per arm: ${p.arms.map(armLine).join("; ")}.`,
  ];
  if (p.inference.visible && p.comparisons.length > 0) {
    for (const c of p.comparisons) {
      summary.push(
        `${c.variantKey} beats control with probability ${pct(c.pBeatsControl)}; relative lift median ${pct(c.relativeLift.median)}, 95% credible interval ${pct(c.relativeLift.ci95Low)} to ${pct(c.relativeLift.ci95High)}.`,
      );
    }
  } else {
    summary.push(`Inference is hidden: ${p.inference.hiddenReason ?? "not enough data yet"}.`);
  }

  const bullets: string[] = [];
  if (p.inference.visible) {
    for (const c of p.comparisons) {
      bullets.push(`Expected loss for ${c.variantKey}: ${pct(c.expectedLoss.ifShipVariant, 2)} points if shipped, ${pct(c.expectedLoss.ifKeepControl, 2)} points if control is kept.`);
    }
  }
  for (const g of report.guardrails) {
    if (!g.inference.visible) {
      bullets.push(`Guardrail "${g.metricName}": inference is hidden (${g.inference.hiddenReason ?? "not enough data yet"}).`);
      continue;
    }
    for (const c of g.comparisons) {
      bullets.push(
        `Guardrail "${g.metricName}" for ${c.variantKey}: probability of harm beyond the ${pct(g.tolerance)} tolerance is ${pct(c.pHarm)} (${c.breached ? "breached" : "within the limit"}).`,
      );
    }
  }
  if (report.srm.evaluated && report.srm.pValue !== null) {
    bullets.push(`Sample ratio check: p-value ${report.srm.pValue.toFixed(4)} against alpha ${plainNumber(report.srm.alpha)} (${report.srm.flagged ? "flagged" : "not flagged"}).`);
  } else {
    bullets.push(`Sample ratio check not evaluated: fewer than ${report.srm.minTotalIdentities} total identities.`);
  }
  bullets.push(
    `Sample progress: ${pct(report.sample.progress, 0)} of the pre-registered minimum of ${report.sample.minIdentitiesPerArm} identities per arm; maximum ${report.sample.maxIdentitiesPerArm}.`,
  );
  bullets.push(`Cross-check against Flagsmith's own statistics: ${report.crossCheck.status.replace(/_/g, " ")}.`);
  for (const r of decision.reasons) bullets.push(`Rule ${decision.rule}: ${r}`);

  const caveats: string[] = [];
  if (simulated) {
    caveats.push("These results come from simulated traffic (every identity carries the trait simulated=true). They demonstrate the workflow and say nothing about real users.");
  }
  if (decision.peekingWarning) {
    caveats.push("Peeking warning: decisions on early data inflate false positives. Wait for the pre-registered sample and duration.");
  }
  for (const cause of decision.likelyCauses) caveats.push(`Likely cause to investigate: ${cause}`);
  if (report.crossCheck.status === "disagree" || report.crossCheck.status === "minor_disagreement") {
    caveats.push("ExPilot and Flagsmith compute different statistics (Beta-Binomial versus a normal approximation, pairwise versus control). Investigate the gap before relying on either number.");
  }

  return MemoSchema.parse({
    headline,
    summary: summary.join(" "),
    bullets,
    recommendation: recommendation(prereg, decision),
    caveats,
    source: "template",
    dataLabel: report.dataLabel,
    generatedAt: input.now.toISOString(),
  });
}
