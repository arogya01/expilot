import { ExpilotError, type Effect } from "@expilot/contracts";

const ITEM = /^([^@:\s]+)(?:@([^:\s]+))?:\s*([+-]?\d+(?:\.\d+)?)%$/;

/**
 * Parses the CLI `--effect` grammar: `variation[@event]:signedPercent` joined by commas.
 * Without `@event` the effect targets `primaryEvent`.
 */
export function parseEffectSpec(spec: string, primaryEvent: string): Effect[] {
  const items = spec.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (items.length === 0) throw new ExpilotError(`Empty effect spec: "${spec}"`);
  const seen = new Set<string>();
  return items.map((item) => {
    const m = ITEM.exec(item);
    if (!m) throw new ExpilotError(`Invalid effect "${item}". Expected variation[@event]:+12%`);
    const variation = m[1] as string;
    const event = m[2] ?? primaryEvent;
    const relativeLift = Number(m[3]) / 100;
    if (!(relativeLift > -1)) throw new ExpilotError(`Effect "${item}" must be greater than -100%`);
    const id = `${variation}@${event}`;
    if (seen.has(id)) throw new ExpilotError(`Duplicate effect for ${id}`);
    seen.add(id);
    return { variation, event, relativeLift };
  });
}

/** Probability of converting on `event` for a variation, given persona multiplier. Clamped to [0, 1]. */
export function conversionProbability(
  baseline: number,
  personaMultiplier: number,
  effects: readonly Effect[],
  variation: string,
  event: string,
): number {
  const e = effects.find((x) => x.variation === variation && x.event === event);
  const p = baseline * personaMultiplier * (1 + (e?.relativeLift ?? 0));
  return Math.min(1, Math.max(0, p));
}
