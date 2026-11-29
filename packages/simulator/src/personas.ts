import type { Persona } from "@expilot/contracts";

/**
 * Named demo personas. Shares and multipliers are chosen so the share-weighted mean
 * multiplier is exactly 1 (0.35*0.7 + 0.25*1.5 + 0.40*0.95 = 1), so the configured baseline
 * rate is the population-level control rate.
 */
export function defaultPersonas(): Persona[] {
  return [
    { name: "Skimming shopper", share: 0.35, baselineMultiplier: 0.7, traits: { device: "desktop", intent: "browsing" } },
    { name: "Careful buyer", share: 0.25, baselineMultiplier: 1.5, traits: { device: "desktop", intent: "comparing" } },
    { name: "Mobile in a hurry", share: 0.4, baselineMultiplier: 0.95, traits: { device: "mobile", intent: "quick_purchase" } },
  ];
}

/** Picks a persona by normalised share using a uniform draw u in [0, 1). */
export function pickPersona(personas: readonly Persona[], u: number): Persona {
  const total = personas.reduce((s, p) => s + p.share, 0);
  let acc = 0;
  for (const p of personas) {
    acc += p.share / total;
    if (u < acc) return p;
  }
  return personas[personas.length - 1] as Persona;
}
