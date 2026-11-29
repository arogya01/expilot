/** Minimal semver handling for SDK floors. No dependency on the `semver` package. */

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** Has a prerelease tag: sorts below the same x.y.z release. */
  prerelease: boolean;
}

const VERSION_RE = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?/;

function part(text: string | undefined): number {
  if (text === undefined || !/^\d+$/.test(text)) return 0;
  return Number.parseInt(text, 10);
}

export function parseVersion(text: string): Version | null {
  const m = VERSION_RE.exec(text.trim());
  if (!m) return null;
  return { major: part(m[1]), minor: part(m[2]), patch: part(m[3]), prerelease: m[4] !== undefined };
}

export function compareVersions(a: Version, b: Version): number {
  for (const k of ["major", "minor", "patch"] as const) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease ? -1 : 1;
}

export function meetsMinimum(version: Version, minimum: string): boolean {
  const min = parseVersion(minimum);
  return min !== null && compareVersions(version, min) >= 0;
}

/** Operators that give a lower bound. `<`, `<=` and `!=` do not. */
const LOWER_BOUND_TOKEN = /^(?:\^|~=|~|>=|>|==|=)?\s*(v?\d.*)$/;

/**
 * The lowest version a declared range allows, or null when the range has no lower bound (`*`, `latest`,
 * `<2`, `workspace:*`, git/file specs). npm ranges (`^12.4.0`, `>=9.1.0 <10`, `a || b`) and Python specifiers
 * (`>=6.3.0,<7`, `==6.3.0`, `~=6.3`) are supported. For `a || b` the minimum across alternatives is used.
 */
export function lowestVersionOfRange(range: string): Version | null {
  const alternatives = range.split("||");
  let lowest: Version | null = null;
  for (const alt of alternatives) {
    let found: Version | null = null;
    for (const token of alt.split(/[\s,]+/).filter(Boolean)) {
      const m = LOWER_BOUND_TOKEN.exec(token);
      if (!m) continue;
      const v = parseVersion(m[1] ?? "");
      if (v) {
        found = v;
        break;
      }
    }
    if (found === null) return null;
    if (lowest === null || compareVersions(found, lowest) < 0) lowest = found;
  }
  return lowest;
}
