import type { Decision, DecisionEngine, PreregBody, PrimaryComparison, StatsReport } from "@expilot/contracts";

const pct = (p: number): string => `${(p * 100).toFixed(1)}%`;
const pts = (v: number): string => `${(v * 100).toFixed(3)} percentage points`;

const SRM_CAUSES = [
  "Assignment or bucketing differs between code paths (for example a different identifier used in some places).",
  "Exposure is logged only for some arms, or a variant crashes or redirects before the exposure event fires.",
  "Bots, crawlers or internal traffic are distributed unevenly across arms.",
  "The variant weights or rollout percentage were changed while the experiment was running.",
  "Identity overrides or segment targeting pin certain identities to one arm.",
  "Sample is simulated or replayed with a skewed generator (check the data label).",
];

type Skeleton = Pick<Decision, "kind" | "rule" | "winner" | "reasons"> & Partial<Pick<Decision, "likelyCauses">>;

function finish(report: StatsReport, now: Date, s: Skeleton): Decision {
  const kind = s.kind;
  const allowedCloseKeys = kind === "SHIP" ? [s.winner as string] : kind === "KEEP_RUNNING" ? [] : ["control"];
  return {
    kind,
    rule: s.rule,
    winner: s.winner,
    allowedCloseKeys,
    recommendedRollout: kind === "SHIP" ? "variant" : kind === "KEEP_RUNNING" ? null : "control",
    reasons: s.reasons,
    peekingWarning: kind === "KEEP_RUNNING",
    likelyCauses: s.likelyCauses ?? [],
    terminal: kind !== "KEEP_RUNNING",
    dataLabel: report.dataLabel,
    evaluatedAt: now.toISOString(),
  };
}

/**
 * Sequential-look protection. The watch loop reads fresh data about every 5 minutes, and a fixed 0.95 posterior threshold
 * checked at every look inflates the false-ship rate (A/A simulation at a 10% baseline, min = powered n, max = 2 x min,
 * 100 looks: 13.9% at 0.95 vs the nominal 5%). Before the maximum sample is reached a SHIP therefore needs
 * 1 - (1 - winThreshold) / EARLY_LOOK_DIVISOR; at the maximum sample (the single final look) the pre-registered winThreshold applies.
 * With a divisor of 10 the same simulation gives about 5%. See scripts/peek-calibration.ts.
 */
export const EARLY_LOOK_DIVISOR = 10;

export function requiredWinProbability(winThreshold: number, maxSampleReached: boolean): number {
  return maxSampleReached ? winThreshold : 1 - (1 - winThreshold) / EARLY_LOOK_DIVISOR;
}

function pBestOf(primary: StatsReport["primary"], variantKey: string): number | null {
  return primary.arms.find((a) => a.variantKey === variantKey)?.pBest ?? null;
}

/**
 * A variant qualifies when it beats control with probability >= `required`. With two or more treatments it must ALSO be
 * the best of all arms with probability >= `required`: shipping the better of two practically tied variants on a
 * pairwise statistic alone is a multiplicity error. With one treatment pBest and pBeatsControl are the same quantity.
 */
function bestQualifier(primary: StatsReport["primary"], required: number): PrimaryComparison | null {
  const multi = primary.comparisons.length > 1;
  let best: PrimaryComparison | null = null;
  for (const c of primary.comparisons) {
    if (c.pBeatsControl < required) continue;
    if (multi) {
      const pb = pBestOf(primary, c.variantKey);
      if (pb === null || pb < required) continue;
    }
    if (best === null || c.pBeatsControl > best.pBeatsControl) best = c;
  }
  return best;
}

/**
 * Apply the pre-registered rules in order; the first that matches wins:
 *  1 SRM_FAILED (evaluated and p < srmAlpha) -> INVALID
 *  2 GUARDRAIL_HARM (any pHarm >= threshold, even before min sample) -> ROLL_BACK
 *  3 BELOW_MIN_SAMPLE / BELOW_MIN_DURATION -> KEEP_RUNNING
 *  4 PRIMARY_WIN (pBeatsControl >= required, and with 2+ treatments pBest >= required; highest wins; every guardrail assessable) -> SHIP
 *    where required = winThreshold at the max sample, else the stricter requiredWinProbability()
 *  5 MAX_SAMPLE_NO_WINNER -> INCONCLUSIVE
 *  6 NO_WINNER_YET -> KEEP_RUNNING
 * Thresholds are read from the PREREG (not from flags precomputed in the report).
 */
export function decide(prereg: PreregBody, report: StatsReport, now: Date): Decision {
  const { srm, sample, primary } = report;

  if (srm.evaluated && srm.pValue !== null && srm.pValue < prereg.stoppingRules.srmAlpha) {
    return finish(report, now, {
      kind: "INVALID",
      rule: "SRM_FAILED",
      winner: null,
      reasons: [
        `Sample ratio mismatch: observed arm sizes do not match the pre-registered split (p = ${srm.pValue.toExponential(2)} < ${prereg.stoppingRules.srmAlpha}).`,
        "Results from this run cannot be trusted, so shipping is blocked. Fix assignment and restart rather than reading the metric.",
      ],
      likelyCauses: SRM_CAUSES,
    });
  }

  const harms: string[] = [];
  for (const g of report.guardrails) {
    for (const c of g.comparisons) {
      if (c.pHarm >= prereg.stoppingRules.guardrailHarmThreshold) {
        harms.push(
          `Guardrail "${g.metricName}" for ${c.variantKey}: probability of harm beyond the ${pct(g.tolerance)} tolerance is ${pct(c.pHarm)} (threshold ${pct(prereg.stoppingRules.guardrailHarmThreshold)}).`,
        );
      }
    }
  }
  if (harms.length > 0) {
    return finish(report, now, { kind: "ROLL_BACK", rule: "GUARDRAIL_HARM", winner: null, reasons: [...harms, "Pre-registered rule: roll back on guardrail harm, even before the minimum sample."] });
  }

  if (!sample.minSampleReached || !sample.minDurationReached) {
    const reasons: string[] = [];
    if (!sample.minSampleReached) {
      reasons.push(`Minimum sample not reached: progress is ${pct(sample.progress)} of ${sample.minIdentitiesPerArm} identities per arm.`);
    }
    if (!sample.minDurationReached) {
      reasons.push(
        sample.elapsedHours === null
          ? `Minimum duration of ${sample.minDurationHours} hours cannot be confirmed because the start time is unknown.`
          : `Minimum duration not reached: ${sample.elapsedHours.toFixed(1)} of ${sample.minDurationHours} hours elapsed.`,
      );
    }
    reasons.push("Peeking warning: do not decide on early looks; the pre-registered rules only allow a ship decision after the minimum sample and duration.");
    return finish(report, now, {
      kind: "KEEP_RUNNING",
      rule: !sample.minSampleReached ? "BELOW_MIN_SAMPLE" : "BELOW_MIN_DURATION",
      winner: null,
      reasons,
    });
  }

  const required = requiredWinProbability(prereg.winThreshold, sample.maxSampleReached);
  const blind = report.guardrails.filter((g) => !g.inference.visible).map((g) => g.metricName);
  const winner = bestQualifier(primary, required);
  const wouldWinAlone = winner === null ? bestQualifier(primary, prereg.winThreshold) : null;

  if (winner && blind.length === 0) {
    const pBest = pBestOf(primary, winner.variantKey);
    const reasons = [
      `${winner.variantKey} beats control on "${primary.metricName}" with probability ${pct(winner.pBeatsControl)} (required ${pct(required)}${sample.maxSampleReached ? "" : `, stricter than the ${pct(prereg.winThreshold)} threshold because the maximum sample is not reached yet and repeated looks inflate false positives`}).`,
      ...(primary.comparisons.length > 1 && pBest !== null ? [`${winner.variantKey} is the best of all ${primary.arms.length} arms with probability ${pct(pBest)}.`] : []),
      `Median relative lift is ${pct(winner.relativeLift.median)} (95% credible interval ${pct(winner.relativeLift.ci95Low)} to ${pct(winner.relativeLift.ci95High)}).`,
      `Expected loss if shipping ${winner.variantKey} is ${pts(winner.expectedLoss.ifShipVariant)}.`,
    ];
    if (report.guardrails.length > 0) reasons.push("No guardrail shows harm beyond its tolerance.");
    return finish(report, now, { kind: "SHIP", rule: "PRIMARY_WIN", winner: winner.variantKey, reasons });
  }

  const gaps: string[] = [];
  if (winner && blind.length > 0) {
    gaps.push(`${winner.variantKey} qualifies on the primary metric, but a SHIP is never issued while a guardrail cannot be assessed: ${blind.join(", ")} (${report.guardrails.filter((g) => !g.inference.visible).map((g) => g.inference.hiddenReason).join("; ")}).`);
  }
  if (wouldWinAlone) {
    gaps.push(
      `${wouldWinAlone.variantKey} reaches ${pct(wouldWinAlone.pBeatsControl)}${primary.comparisons.length > 1 ? " against control" : ""}, above the ${pct(prereg.winThreshold)} threshold, but ${primary.comparisons.length > 1 ? "it is not the clear best of all arms and " : ""}the stricter ${pct(required)} required before the maximum sample is not met.`,
    );
  } else if (primary.comparisons.length > 1 && !winner) {
    const tied = primary.comparisons.filter((c) => c.pBeatsControl >= prereg.winThreshold).map((c) => c.variantKey);
    if (tied.length > 1) gaps.push(`${tied.join(" and ")} each beat control but neither is clearly the best of all arms (practically tied).`);
  }

  if (sample.maxSampleReached) {
    const reasons = [`Maximum sample of ${sample.maxIdentitiesPerArm} identities per arm reached with no variant at or above ${pct(prereg.winThreshold)} probability of beating control.`, ...gaps];
    if (primary.comparisons.length === 0) {
      reasons.push(`Inference is hidden: ${primary.inference.hiddenReason ?? "below Flagsmith floors"}.`);
    }
    for (const c of primary.comparisons) {
      reasons.push(
        `${c.variantKey}: probability of beating control ${pct(c.pBeatsControl)}; expected loss if shipped ${pts(c.expectedLoss.ifShipVariant)}, if control is kept ${pts(c.expectedLoss.ifKeepControl)}.`,
      );
    }
    reasons.push("Keep control.");
    return finish(report, now, { kind: "INCONCLUSIVE", rule: "MAX_SAMPLE_NO_WINNER", winner: null, reasons });
  }

  const reasons = [
    gaps.length > 0
      ? "Minimum sample and duration are met, but a SHIP is not allowed yet and the maximum sample has not been reached."
      : "Minimum sample and duration are met, but no variant has reached the win threshold and the maximum sample has not been reached.",
    ...gaps,
  ];
  for (const c of primary.comparisons) reasons.push(`${c.variantKey}: probability of beating control ${pct(c.pBeatsControl)} (required ${pct(required)}).`);
  if (primary.comparisons.length === 0) reasons.push(`Inference is hidden: ${primary.inference.hiddenReason ?? "below Flagsmith floors"}.`);
  reasons.push("Peeking warning: keep running until the pre-registered stopping point.");
  return finish(report, now, { kind: "KEEP_RUNNING", rule: "NO_WINNER_YET", winner: null, reasons });
}

/**
 * KEEP_RUNNING / STALE_RESULTS: the readout service uses this INSTEAD of decide() when the Flagsmith payload is older than
 * a refresh that was requested (the refresh failed, timed out or is still running) or older than the maximum age.
 * No SHIP, ROLL_BACK or INVALID may be drawn from data that is known to be out of date.
 */
export function staleDecision(report: StatsReport, now: Date, reasons: readonly string[]): Decision {
  return finish(report, now, {
    kind: "KEEP_RUNNING",
    rule: "STALE_RESULTS",
    winner: null,
    reasons: [...reasons, "No terminal decision is drawn from stale data: take a fresh readout after the refresh cooldown."],
  });
}

export function createDecisionEngine(): DecisionEngine {
  return { decide };
}
