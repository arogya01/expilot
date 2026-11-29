import type { CrossCheck, CrossCheckRow, NormalizedMetric, PrimaryReport } from "@expilot/contracts";

export const CROSS_CHECK_MINOR_TOLERANCE = 0.05;
export const CROSS_CHECK_DISAGREE_TOLERANCE = 0.15;

/**
 * Compare ExPilot's pairwise P(beats control) with Flagsmith's chance_to_win (normal approximation, pairwise vs control,
 * direction-adjusted). Statuses: max |diff| <= 0.05 agree, <= 0.15 minor_disagreement, above that disagree.
 * A gap is a flag for a human, never a claim that Flagsmith is wrong: the two methods differ (Beta-Binomial vs delta method).
 */
export function crossCheck(
  primary: PrimaryReport,
  flagsmithMetric: NormalizedMetric | undefined,
  flagsmithSrmPValue: number | null = null,
): CrossCheck {
  const notes: string[] = [
    "Flagsmith uses a normal approximation (delta method) per treatment versus control; ExPilot uses an independent Beta-Binomial model. Small gaps are expected, especially at low counts.",
  ];
  if (flagsmithSrmPValue !== null) notes.push(`Flagsmith also reported an SRM p-value of ${flagsmithSrmPValue}; ExPilot's SRM check is the one used for decisions.`);
  const base = { minorTolerance: CROSS_CHECK_MINOR_TOLERANCE, disagreeTolerance: CROSS_CHECK_DISAGREE_TOLERANCE };

  if (!flagsmithMetric) {
    return { ...base, status: "unavailable", rows: [], notes: [...notes, "Flagsmith returned no results for the primary metric."] };
  }
  if (!primary.inference.visible) {
    return { ...base, status: "unavailable", rows: [], notes: [...notes, `ExPilot inference is hidden (${primary.inference.hiddenReason ?? "below floors"}).`] };
  }

  const rows: CrossCheckRow[] = primary.comparisons.map((c) => {
    const fi = flagsmithMetric.flagsmithInference[c.variantKey] ?? null;
    const rowNotes: string[] = [];
    if (fi === null) rowNotes.push("Flagsmith hid inference for this variant.");
    if (primary.direction === "down") rowNotes.push("Lower is better: Flagsmith lift is direction-adjusted, ExPilot's median lift keeps the raw sign.");
    return {
      metricName: primary.metricName,
      variantKey: c.variantKey,
      expilotPBeatsControl: c.pBeatsControl,
      flagsmithChanceToWin: fi ? fi.chance_to_win : null,
      absDiff: fi ? Math.abs(c.pBeatsControl - fi.chance_to_win) : null,
      flagsmithLift: fi ? fi.lift : null,
      expilotMedianLift: c.relativeLift.median,
      note: rowNotes.length ? rowNotes.join(" ") : null,
    };
  });

  const diffs = rows.flatMap((r) => (r.absDiff === null ? [] : [r.absDiff]));
  if (diffs.length === 0) return { ...base, status: "unavailable", rows, notes: [...notes, "No variant had inference from both sources."] };
  const worst = Math.max(...diffs);
  const status = worst <= CROSS_CHECK_MINOR_TOLERANCE ? "agree" : worst <= CROSS_CHECK_DISAGREE_TOLERANCE ? "minor_disagreement" : "disagree";
  if (status !== "agree") notes.push("The two engines differ by more than the tolerance; review the counts before acting. Neither number is declared wrong.");
  return { ...base, status, rows, notes };
}
