/**
 * Canonical JSON used for every sha256 in ExPilot (prereg lock, amendments, audit chain, approval payloads).
 * Rules: object keys sorted by UTF-16 code unit order, no whitespace, `undefined` object members dropped,
 * arrays keep order, non-finite numbers throw. The hash is sha256 hex of the UTF-8 bytes of this string.
 * (The hashing itself lives in @expilot/agent so this package stays free of node:crypto and browser-safe.)
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalize: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalize(v))).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const v = obj[k];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${canonicalize(v)}`);
      }
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalize: unsupported type ${typeof value}`);
  }
}
