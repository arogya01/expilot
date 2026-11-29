/** Literal values the cleanup evaluator can reason about, plus helpers to render them back to source. */

export type LitValue = string | number | boolean | null | undefined;

/** A statically known value. `derived` is true when it depends on the experiment (flag read) rather than being a plain constant. */
export interface Lit {
  readonly v: LitValue;
  readonly derived: boolean;
}

export function isTruthy(v: LitValue): boolean {
  return Boolean(v);
}

export function isNullish(v: LitValue): boolean {
  return v === null || v === undefined;
}

export type QuoteStyle = "'" | '"';

export function quoteString(value: string, quote: QuoteStyle): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .split(quote)
    .join(`\\${quote}`);
  return `${quote}${escaped}${quote}`;
}

export function literalText(v: LitValue, quote: QuoteStyle): string {
  if (typeof v === "string") return quoteString(v, quote);
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "number" && (v < 0 || Object.is(v, -0))) return `(${String(v)})`;
  return String(v);
}

/** True when `s` can be emitted verbatim as JSX text without changing what React renders. */
export function isJsxTextSafe(s: string): boolean {
  return s.length > 0 && s === s.trim() && !/[{}<>&\r\n ]/.test(s);
}

/** Returns a JSX attribute string literal (`"..."`) for `s`, or null when it cannot be expressed without escapes. */
export function jsxAttributeString(s: string): string | null {
  if (/[&\r\n\\]/.test(s)) return null;
  if (!s.includes('"')) return `"${s}"`;
  if (!s.includes("'")) return `'${s}'`;
  return null;
}
