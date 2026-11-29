import { CONTROL_VARIANT_KEY } from "@expilot/contracts";
import { bucketFraction } from "./hash.js";
import type { MockState } from "./store.js";
import type { ExperimentRow, FeatureRow, OptionRow } from "./types.js";

/** One element of `flags[]` in the identities response (contract 8.3). */
export interface EvaluatedFlag {
  id: number;
  feature: { id: number; name: string; type: "STANDARD" | "MULTIVARIATE" };
  enabled: boolean;
  feature_state_value: string | number | boolean | null;
  /** null for non-multivariate features; `control` on fall-through; otherwise the option key. */
  variant: string | null;
  metadata?: { experiment: { id: number; name: string; in_experiment: boolean } };
}

export function optionValue(option: OptionRow): string | number | boolean | null {
  switch (option.type) {
    case "unicode":
      return option.stringValue;
    case "int":
      return option.integerValue;
    case "bool":
      return option.booleanValue;
  }
}

/** Walk cumulative weights (percent); a draw beyond the sum falls through to control (returns null). */
export function pickByWeight(options: OptionRow[], weights: number[], drawPercent: number): OptionRow | null {
  let cumulative = 0;
  for (let i = 0; i < options.length; i += 1) {
    cumulative += weights[i] ?? 0;
    if (drawPercent < cumulative) return options[i] ?? null;
  }
  return null;
}

function sortedOptions(feature: FeatureRow): OptionRow[] {
  return [...feature.options].sort((a, b) => a.id - b.id);
}

function envDefaultFlag(feature: FeatureRow, identifier: string): Pick<EvaluatedFlag, "enabled" | "feature_state_value" | "variant"> {
  if (feature.options.length === 0) {
    return { enabled: feature.env.enabled, feature_state_value: feature.initialValue, variant: null };
  }
  const options = sortedOptions(feature);
  const draw = bucketFraction("env", feature.id, identifier) * 100;
  const picked = pickByWeight(options, options.map((o) => o.envAllocation), draw);
  return picked
    ? { enabled: feature.env.enabled, feature_state_value: optionValue(picked), variant: picked.key }
    : { enabled: feature.env.enabled, feature_state_value: feature.initialValue, variant: CONTROL_VARIANT_KEY };
}

/**
 * Identities falling inside the rollout percentage are split by the experiment's variant weights (control gets the
 * remainder, contract 5.1); the rest fall through to the environment default. The rollout override applies for
 * any non-completed experiment whose rollout is enabled (so `pause` keeps serving variants), but
 * `metadata.experiment` is only emitted while the experiment is `running` (contract 5.3).
 */
function overrideApplies(experiment: ExperimentRow): boolean {
  return experiment.status !== "completed" && experiment.rollout.enabled;
}

export function evaluateFeature(state: MockState, feature: FeatureRow, identifier: string): EvaluatedFlag {
  const base = {
    id: feature.id * 10,
    feature: { id: feature.id, name: feature.name, type: feature.options.length > 0 ? ("MULTIVARIATE" as const) : ("STANDARD" as const) },
  };
  const experiment = state.activeExperimentFor(feature.id);
  let inExperiment = false;
  let served = envDefaultFlag(feature, identifier);

  if (experiment && overrideApplies(experiment)) {
    const rolloutDraw = bucketFraction("rollout", experiment.id, feature.id, identifier) * 100;
    if (rolloutDraw < experiment.rollout.rolloutPercentage) {
      inExperiment = true;
      const options = sortedOptions(feature);
      const weights = options.map(
        (o) => experiment.rollout.mvValues.find((v) => v.multivariate_feature_option === o.id)?.percentage_allocation ?? 0,
      );
      const draw = bucketFraction("variant", experiment.id, feature.id, identifier) * 100;
      const picked = pickByWeight(options, weights, draw);
      served = picked
        ? { enabled: true, feature_state_value: optionValue(picked), variant: picked.key }
        : { enabled: true, feature_state_value: experiment.rollout.featureStateValue.value, variant: CONTROL_VARIANT_KEY };
    }
  }

  const flag: EvaluatedFlag = { ...base, ...served };
  if (experiment && experiment.status === "running") {
    flag.metadata = { experiment: { id: experiment.id, name: experiment.name, in_experiment: inExperiment } };
  }
  return flag;
}
