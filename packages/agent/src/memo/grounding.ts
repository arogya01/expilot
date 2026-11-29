import type { Decision, GroundingResult, GroundingValidator, Memo, PreregBody, StatsReport } from "@expilot/contracts";

export interface GroundingPayload {
  report: StatsReport;
  decision: Decision;
  prereg: PreregBody;
}

/** Keys whose numbers are bookkeeping, not facts a memo may quote. */
const IGNORED_KEYS = new Set(["schemaVersion", "seed", "index"]);

/**
 * A number in prose: an optional sign glued to the digits (hyphen-minus, U+2212 or +), digits with optional thousands
 * separators and decimals (or a leading-dot decimal such as .87), and an optional % or k/m suffix. Digits glued to
 * identifiers (v2, checkout_2) and dotted versions (1.2.3) are not numbers. The sign IS part of the token: "-45.2%"
 * and "45.2%" are different claims.
 */
const NUMBER_RE = /(?<![\w.])([-\u2212+])?(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?!\d|\.\d)(%|[kKmM](?![A-Za-z]))?/g;
/** Gate names are labels, not statistics. */
const GATE_LABEL_RE = /\bGate [12]\b/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T/;
/** Spelled-out quantities the digit extractor cannot see. A memo that uses them is rejected (the prompt demands digits). */
const WORD_NUMBER_RES: readonly RegExp[] = [
  /\b(?:double[ds]?|doubling|halved?|halving|tripl(?:e[ds]?|ing)|quadrupl(?:e[ds]?|ing)|twice|thrice)\b/gi,
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?\s+(?:percent|per cent|percentage points?)\b/gi,
];

export interface NumberToken {
  raw: string;
  /** Numeric value as written, SIGNED (percent NOT divided). */
  value: number;
  decimals: number;
  percent: boolean;
  multiplier: number;
  /** True when the text carried an explicit minus sign. */
  negative: boolean;
  /** True when the text carried any explicit sign (+ or minus): the magnitude shortcut then does not apply. */
  signed: boolean;
}

/** Map any Unicode decimal digit (fullwidth, Arabic-Indic, Devanagari, ...) to ASCII, then NFKC-normalise. */
export function normalizeDigits(text: string): string {
  const isNd = (cp: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(cp));
  let out = "";
  for (const ch of text.normalize("NFKC")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 128 || !isNd(cp)) {
      out += ch;
      continue;
    }
    // Nd characters come in aligned runs of ten starting at digit zero.
    let start = cp;
    while (isNd(start - 1)) start -= 1;
    out += String((cp - start) % 10);
  }
  return out;
}

export function extractNumbers(text: string): NumberToken[] {
  const out: NumberToken[] = [];
  for (const m of normalizeDigits(text).replace(GATE_LABEL_RE, "Gate").matchAll(NUMBER_RE)) {
    const digits = (m[2] ?? "").replace(/,/g, "");
    const suffix = m[3] ?? "";
    const dot = digits.indexOf(".");
    const negative = m[1] === "-" || m[1] === "\u2212";
    const signed = m[1] !== undefined;
    const magnitude = Number.parseFloat(digits.startsWith(".") ? `0${digits}` : digits);
    out.push({
      raw: m[0],
      value: negative ? -magnitude : magnitude,
      decimals: dot === -1 ? 0 : digits.length - dot - 1,
      percent: suffix === "%",
      multiplier: suffix === "" || suffix === "%" ? 1 : suffix.toLowerCase() === "k" ? 1e3 : 1e6,
      negative,
      signed,
    });
  }
  return out;
}

/**
 * A payload number a memo may quote. `leaf` numbers are fractions or counts straight from the stats; a percent
 * token in prose matches `leaf * 100` only. `pct` numbers were already written as percentages (payload strings such
 * as "95%", or percent-unit leaves like a traffic weight), so a percent token matches them as written.
 */
export interface AllowedNumber {
  value: number;
  kind: "leaf" | "text" | "pct";
}

const PERCENT_UNIT_KEY_RE = /weight|percent|pct/i;

/** Every number a memo is allowed to quote: numeric leaves of the payload, numbers inside payload strings, and key-name digits (ci95 -> 95). */
export function collectAllowedNumbers(payload: GroundingPayload): AllowedNumber[] {
  const nums: AllowedNumber[] = [];
  const addText = (text: string): void => {
    if (ISO_DATE_RE.test(text)) return;
    for (const t of extractNumbers(text)) nums.push({ value: t.value * t.multiplier, kind: t.percent ? "pct" : "text" });
  };
  const walk = (v: unknown, depth: number, key: string): void => {
    if (depth > 30) return;
    if (typeof v === "number") {
      if (Number.isFinite(v)) {
        nums.push({ value: v, kind: "leaf" });
        if (PERCENT_UNIT_KEY_RE.test(key)) nums.push({ value: v, kind: "pct" });
      }
    } else if (typeof v === "string") {
      addText(v);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, key);
    } else if (v !== null && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (IGNORED_KEYS.has(k)) continue;
        for (const d of k.matchAll(/(?<=[A-Za-z])(\d+)/g)) {
          const n = Number.parseInt(d[1] ?? "0", 10);
          nums.push({ value: n, kind: "leaf" }, { value: n, kind: "pct" });
        }
        // Record keys that are variant ids are strings and may carry digits.
        addText(k);
        walk(val, depth + 1, k);
      }
    }
  };
  walk(payload, 0, "");
  return nums;
}

/**
 * Signed comparison. "-45.2%" matches only a negative payload value and "+45.2%" only a positive one; an unsigned token matches the positive value
 * and may also quote the magnitude of a negative one ("dropped 25%"), which is how people write decreases.
 * A percent token matches fractions (x * 100) and numbers already written as percentages, never a raw count.
 */
function matches(token: NumberToken, allowed: readonly AllowedNumber[]): boolean {
  const tol = 0.5 * 10 ** -token.decimals * token.multiplier + 1e-9;
  const target = token.value * token.multiplier;
  const near = (x: number): boolean => Math.abs(x - target) <= tol || (!token.signed && Math.abs(Math.abs(x) - target) <= tol);
  return allowed.some((a) => {
    if (token.percent) return a.kind === "pct" ? near(a.value) : a.kind === "leaf" && near(a.value * 100);
    return a.kind !== "pct" && near(a.value);
  });
}

/** Every text field of the memo that a reader will see. */
export function memoTexts(memo: Pick<Memo, "headline" | "summary" | "bullets" | "recommendation" | "caveats">): string[] {
  return [memo.headline, memo.summary, ...memo.bullets, memo.recommendation, ...memo.caveats];
}

/**
 * Rejects any number in the memo that is not in the payload within the precision it is written at
 * (0.973 matches "0.97" and "97.3%" and "97%"; "98%" does not). Signs are significant. Spelled-out quantities
 * ("doubling", "ninety-seven percent") are rejected outright because they cannot be checked; the narrator prompt requires digits.
 */
export function groundNumbers(memo: Pick<Memo, "headline" | "summary" | "bullets" | "recommendation" | "caveats">, payload: GroundingPayload): GroundingResult {
  const allowed = collectAllowedNumbers(payload);
  const ungrounded: string[] = [];
  for (const text of memoTexts(memo)) {
    for (const token of extractNumbers(text)) {
      if (!matches(token, allowed) && !ungrounded.includes(token.raw)) ungrounded.push(token.raw);
    }
    for (const re of WORD_NUMBER_RES) {
      for (const m of text.matchAll(re)) if (!ungrounded.includes(m[0])) ungrounded.push(m[0]);
    }
  }
  return { ok: ungrounded.length === 0, ungroundedNumbers: ungrounded };
}

export function createGroundingValidator(): GroundingValidator {
  return { validate: (memo, payload) => groundNumbers(memo, payload) };
}
