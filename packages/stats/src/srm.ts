import { SRM_MIN_TOTAL_IDENTITIES, type PreregBody, type SrmReport } from "@expilot/contracts";
import { chiSquareSurvival } from "./special.js";

/** Pre-registered shares over ALL arms: treatments weight/100 each, control the remainder. */
export function expectedShares(prereg: PreregBody): Record<string, number> {
  const shares: Record<string, number> = {};
  let treated = 0;
  for (const v of prereg.variations) {
    shares[v.key] = v.weight / 100;
    treated += v.weight / 100;
  }
  return { control: 1 - treated, ...shares };
}

/** Chi-square goodness-of-fit statistic (observed counts vs expected shares). Exact p-value from the incomplete gamma. */
export function srmChiSquare(observed: Readonly<Record<string, number>>, shares: Readonly<Record<string, number>>): { chiSquare: number; df: number; pValue: number } {
  const keys = Object.keys(shares);
  const total = keys.reduce((s, k) => s + (observed[k] ?? 0), 0);
  let chi = 0;
  for (const k of keys) {
    const exp = total * (shares[k] as number);
    if (exp <= 0) continue;
    const o = observed[k] ?? 0;
    chi += ((o - exp) * (o - exp)) / exp;
  }
  const df = keys.length - 1;
  return { chiSquare: chi, df, pValue: df > 0 ? chiSquareSurvival(chi, df) : 1 };
}

/**
 * SRM against the pre-registered split. Only evaluated at >= SRM_MIN_TOTAL_IDENTITIES total identities.
 * Identities seen in a variant that is NOT in the pre-registration are an assignment failure by definition
 * (expected share 0): reported as flagged with pValue 0 and no chi-square statistic.
 */
export function computeSrm(prereg: PreregBody, identitiesByArm: Readonly<Record<string, number>>): SrmReport {
  const shares = expectedShares(prereg);
  const alpha = prereg.stoppingRules.srmAlpha;
  const observed: Record<string, number> = { ...identitiesByArm };
  for (const k of Object.keys(shares)) observed[k] ??= 0;
  const total = Object.values(observed).reduce((s, n) => s + n, 0);
  const base = { minTotalIdentities: SRM_MIN_TOTAL_IDENTITIES, observed, expectedShares: shares, alpha };
  const df = Object.keys(shares).length - 1;
  if (total < SRM_MIN_TOTAL_IDENTITIES) {
    return { ...base, evaluated: false, chiSquare: null, degreesOfFreedom: df, pValue: null, flagged: false };
  }
  const unexpected = Object.entries(observed).some(([k, n]) => !(k in shares) && n > 0);
  if (unexpected) {
    return { ...base, evaluated: true, chiSquare: null, degreesOfFreedom: df, pValue: 0, flagged: true };
  }
  const { chiSquare, pValue } = srmChiSquare(observed, shares);
  return { ...base, evaluated: true, chiSquare, degreesOfFreedom: df, pValue, flagged: pValue < alpha };
}
