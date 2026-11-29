import {
  ContractError,
  CooldownError,
  FlagsmithApiError,
  RESULTS_REFRESH_COOLDOWN_SECONDS,
  type AuditSink,
  type Clock,
  type FlagsmithCallRecord,
} from "@expilot/contracts";
import type { ZodType } from "zod";
import { redactDeep, summarizeResponse } from "./redact.js";
import { normalizeApiUrl } from "./url.js";

export type HttpMethod = "GET" | "POST" | "PATCH";
export type QueryValue = string | number | undefined | readonly (string | number)[];

export interface HttpRequest {
  method: HttpMethod;
  /** Path relative to the API base. `{env}` is replaced by the (url-encoded) environment key; audit keeps the placeholder. */
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Nonce of the consumed approval, recorded in the audit event. */
  approvalNonce?: string;
}

export interface HttpDeps {
  experimentKey: string;
  clock: Clock;
  audit: AuditSink;
  fetch?: typeof fetch;
}

export interface HttpClientConfig {
  apiUrl: string;
  orgApiKey: string;
  environmentKey: string;
}

/** Only idempotent GETs are retried (never POST/PATCH). 429 is never retried: it becomes a CooldownError. */
export const GET_RETRY_STATUSES: readonly number[] = [408, 502, 503, 504];
export const GET_MAX_ATTEMPTS = 3;
export const GET_RETRY_BASE_DELAY_MS = 250;
export const REQUEST_TIMEOUT_MS = 30_000;

export interface HttpClient {
  /** Returns the parsed JSON body, or undefined for an empty body (e.g. 202). Throws typed errors. */
  json(req: HttpRequest): Promise<unknown>;
}

/** Retry-After: delta-seconds or an HTTP date. Falls back to the contract's 300 s cooldown. Clamped to >= 1. */
export function parseRetryAfter(header: string | null, now: Date): number {
  if (header === null) return RESULTS_REFRESH_COOLDOWN_SECONDS;
  const t = header.trim();
  if (/^\d+$/.test(t)) return Math.max(1, Number.parseInt(t, 10));
  const at = Date.parse(t);
  if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - now.getTime()) / 1000));
  return RESULTS_REFRESH_COOLDOWN_SECONDS;
}

function buildQuery(query: HttpRequest["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (typeof v === "object") for (const item of v) params.append(k, String(item));
    else params.append(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

export function createHttpClient(config: HttpClientConfig, deps: HttpDeps): HttpClient {
  const base = normalizeApiUrl(config.apiUrl);
  const doFetch = deps.fetch ?? globalThis.fetch;
  const secrets = [config.orgApiKey, config.environmentKey];
  const envSegment = encodeURIComponent(config.environmentKey);

  const scrubText = (s: string): string => redactDeep(s, secrets) as string;

  async function record(call: FlagsmithCallRecord, bestEffort: boolean): Promise<void> {
    try {
      await deps.audit.append({ experimentKey: deps.experimentKey, type: "flagsmith.call", actor: "system", data: call });
    } catch (err) {
      if (!bestEffort) throw err;
    }
  }

  async function json(req: HttpRequest): Promise<unknown> {
    const qs = buildQuery(req.query);
    const logicalPath = `${req.path}${qs}`;
    const url = `${base}${req.path.replace("{env}", envSegment)}${qs}`;
    const hasBody = req.body !== undefined;
    const headers: Record<string, string> = {
      Authorization: `Api-Key ${config.orgApiKey}`,
      Accept: "application/json",
    };
    if (hasBody) headers["Content-Type"] = "application/json";
    const maxAttempts = req.method === "GET" ? GET_MAX_ATTEMPTS : 1;
    const startedAt = deps.clock.now().getTime();
    const durationMs = () => Math.max(0, deps.clock.now().getTime() - startedAt);
    const baseRecord = {
      method: req.method,
      path: logicalPath,
      ...(hasBody ? { requestBody: redactDeep(req.body, secrets) } : {}),
      ...(req.approvalNonce ? { approvalNonce: req.approvalNonce } : {}),
    } as const;

    let lastFailure: string | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: req.method,
          headers,
          ...(hasBody ? { body: JSON.stringify(req.body) } : {}),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        lastFailure = scrubText(err instanceof Error ? err.message : String(err));
        if (attempt < maxAttempts) {
          await deps.clock.sleep(GET_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
          continue;
        }
        await record({ ...baseRecord, status: null, durationMs: durationMs(), error: `network error: ${lastFailure}` }, true);
        throw new FlagsmithApiError({
          status: 0,
          method: req.method,
          path: logicalPath,
          message: `Flagsmith ${req.method} ${logicalPath} failed: network error: ${lastFailure}`,
        });
      }

      const text = await res.text();
      if (res.ok) {
        let parsed: unknown;
        if (text.trim() !== "") {
          try {
            parsed = JSON.parse(text);
          } catch (cause) {
            await record({ ...baseRecord, status: res.status, durationMs: durationMs(), error: "response is not JSON" }, true);
            throw new ContractError(`Flagsmith ${req.method} ${logicalPath} returned ${res.status} with a non-JSON body`, {
              endpoint: `${req.method} ${logicalPath}`,
              cause,
            });
          }
        }
        await record(
          { ...baseRecord, status: res.status, durationMs: durationMs(), responseSummary: summarizeResponse(redactDeep(parsed, secrets)) },
          false,
        );
        return parsed;
      }

      if (req.method === "GET" && GET_RETRY_STATUSES.includes(res.status) && attempt < maxAttempts) {
        lastFailure = `status ${res.status}`;
        await deps.clock.sleep(GET_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }

      const body = parseErrorBody(text, secrets);
      if (res.status === 429) {
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"), deps.clock.now());
        await record({ ...baseRecord, status: 429, durationMs: durationMs(), error: `429 retry_after=${retryAfter}s` }, true);
        throw new CooldownError(retryAfter);
      }
      await record({ ...baseRecord, status: res.status, durationMs: durationMs(), error: `HTTP ${res.status}`, responseSummary: body }, true);
      throw new FlagsmithApiError({ status: res.status, method: req.method, path: logicalPath, body });
    }
    /* c8 ignore next 2: the loop always returns or throws */
    throw new FlagsmithApiError({ status: 0, method: req.method, path: logicalPath, message: `exhausted retries: ${lastFailure ?? "unknown"}` });
  }

  return { json };
}

function parseErrorBody(text: string, secrets: readonly string[]): unknown {
  if (text.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text.slice(0, 2000);
  }
  return redactDeep(parsed, secrets);
}

/** Validate a body with a zod schema; ContractError (never a raw ZodError) on violation. */
export function parseWith<T>(schema: ZodType<T>, value: unknown, endpoint: string, what: "request" | "response"): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new ContractError(`Flagsmith ${what} violates the contract for ${endpoint}: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, {
    endpoint,
    details: r.error.issues,
  });
}
