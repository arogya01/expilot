export const REDACTED = "[REDACTED]";

/** Object keys whose values are never written to the audit log. */
const SECRET_KEY =
  /^(authorization|proxy-authorization|x-environment-key|x-api-key|apikey|secret|signature|password|passwd|token|access[-_]?token|refresh[-_]?token|bearer|cookie|set-cookie)$|api[-_]?key$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /Api-Key\s+[^\s"']+/gi,
  /Bearer\s+[^\s"']+/gi,
  /sk-ant-[A-Za-z0-9_-]+/g,
];

const MAX_DEPTH = 24;
const MIN_SECRET_LENGTH = 6;

export interface RedactOptions {
  /** Literal secret values (runtime keys) scrubbed wherever they appear inside strings. */
  secrets?: readonly (string | null | undefined)[];
}

/** Extra patterns for text that leaves the machine (repo grep results sent to the LLM): vendor key formats and secret-looking assignments. */
const TEXT_SECRET_PATTERNS: readonly RegExp[] = [
  ...SECRET_VALUE_PATTERNS,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
const SECRET_ASSIGNMENT_RE = /((?:secret|password|passwd|token|api[-_]?key|private[-_]?key|access[-_]?key)\w*["']?\s*[:=]\s*)(["']?)[^\s"',;)]+/gi;

/** Scrub secret-looking substrings from free text before it is sent anywhere (LLM tool results). */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const re of TEXT_SECRET_PATTERNS) out = out.replace(re, (m) => (/^(Api-Key|Bearer)/i.test(m) ? `${m.split(/\s+/)[0]} ${REDACTED}` : REDACTED));
  return out.replace(SECRET_ASSIGNMENT_RE, (_m, lead: string, quote: string) => `${lead}${quote}${REDACTED}`);
}

function scrubString(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, (m) => (/^(Api-Key|Bearer)/i.test(m) ? `${m.split(/\s+/)[0]} ${REDACTED}` : REDACTED));
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join(REDACTED);
  return out;
}

/**
 * Deep-redacts a value for the audit log: secret-looking keys are replaced, Api-Key/Bearer/sk-ant strings and
 * any literal runtime secrets are scrubbed. Returns plain JSON-safe data (undefined dropped, NaN -> null).
 */
export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const secrets = (options.secrets ?? []).filter((s): s is string => typeof s === "string" && s.length >= MIN_SECRET_LENGTH);
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return "[TRUNCATED]";
    if (typeof v === "string") return scrubString(v, secrets);
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? REDACTED : walk(val, depth + 1);
    }
    return out;
  };
  return JSON.parse(JSON.stringify(walk(value, 0)) ?? "null") as unknown;
}
