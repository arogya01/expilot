/** Key redaction for audit records and error bodies. Variant keys (`key`) and event names are NOT secrets. */

export const REDACTED = "[REDACTED]";

const SECRET_KEY = /^(authorization|api[_-]?key|x-environment-key|password|passwd|secret|token|credentials?|signature|private[_-]?key|access[_-]?key)$/i;

/** Deep copy with secret-named fields masked and any known secret VALUE scrubbed from every string. */
export function redactDeep(value: unknown, secrets: readonly string[] = []): unknown {
  const known = secrets.filter((s) => s.length >= 8);
  const scrubString = (s: string): string => known.reduce((acc, secret) => acc.split(secret).join(REDACTED), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SECRET_KEY.test(k) ? REDACTED : walk(inner);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}

/** Small response summary for audit: ids/status/name/count, never the whole body. */
export function summarizeResponse(body: unknown): unknown {
  if (body === undefined) return undefined;
  if (Array.isArray(body)) return { count: body.length };
  if (body !== null && typeof body === "object") {
    const o = body as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ["id", "status", "name", "count", "warehouse_type"]) {
      const v = o[k];
      if (v !== undefined && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) out[k] = v;
    }
    if (Array.isArray(o["results"])) out["resultsLength"] = o["results"].length;
    if (o["results"] === null) out["results"] = null;
    const results = o["results"];
    if (results !== null && typeof results === "object" && !Array.isArray(results)) out["results"] = summarizeResultsObject(results as Record<string, unknown>);
    return out;
  }
  return undefined;
}

/**
 * GET experiments/{id}/results/ answers `{results: {as_of, last_error_at, refresh_requested_at, is_final, payload}}`. The audit keeps the
 * freshness fields and the per-arm counts (n, sum) of each metric, which are exactly what a readout's decision rests on.
 */
export function summarizeResultsObject(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["as_of", "refresh_requested_at", "last_error_at", "is_final"]) {
    const v = r[k];
    if (v === null || typeof v === "string" || typeof v === "boolean") out[k] = v;
  }
  const payload = r["payload"];
  if (payload === null) out["payload"] = null;
  else if (payload !== null && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    out["srm_p_value"] = typeof p["srm_p_value"] === "number" ? p["srm_p_value"] : null;
    const metrics = Array.isArray(p["metrics"]) ? p["metrics"] : [];
    out["metrics"] = metrics.flatMap((m) => {
      if (m === null || typeof m !== "object") return [];
      const mm = m as Record<string, unknown>;
      const variants = mm["variants"];
      const arms: Record<string, { n: unknown; sum: unknown }> = {};
      if (variants !== null && typeof variants === "object") {
        for (const [key, v] of Object.entries(variants as Record<string, unknown>)) {
          if (v !== null && typeof v === "object") arms[key] = { n: (v as Record<string, unknown>)["n"], sum: (v as Record<string, unknown>)["sum"] };
        }
      }
      return [{ metric_id: mm["metric_id"], arms }];
    });
  }
  return out;
}
