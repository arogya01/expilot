import { ContractError } from "@expilot/contracts";

/** Ensure exactly one trailing slash. Throws ContractError for a value that is not an absolute http(s) URL. */
export function normalizeApiUrl(apiUrl: string): string {
  const u = parseHttpUrl(apiUrl, "apiUrl");
  u.hash = "";
  u.search = "";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/`;
  return u.toString();
}

function parseHttpUrl(value: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(value);
  } catch (cause) {
    throw new ContractError(`${what} is not a valid URL`, { cause });
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ContractError(`${what} must be an http(s) URL`);
  }
  return u;
}

/**
 * Derive the SDK events base URL for SELF-HOSTED Flagsmith (Flagsmith-DB events mode) from the Admin/SDK API URL.
 * The SDKs append `v1/events` to `eventsApiUrl`, so the base must end in `/api/`, never `/api/v1/`
 * (`/api/v1/` would post to `/api/v1/v1/events` and 404). Contract: docs/flagsmith-contract.md section 8.
 *
 *   http://host:8000/api/v1/  ->  http://host:8000/api/
 *   https://x.io/flagsmith/api/v1  ->  https://x.io/flagsmith/api/
 *
 * Flagsmith Cloud keeps its SDK default (https://events.api.flagsmith.com/); do not use this for Cloud.
 * An API URL whose path does not end in `/api` or `/api/v1` is refused: set the events URL explicitly.
 */
export function eventsBaseUrl(apiUrl: string): string {
  const u = parseHttpUrl(apiUrl, "apiUrl");
  let path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/api/v1")) path = path.slice(0, -"/v1".length);
  else if (!path.endsWith("/api")) {
    throw new ContractError(
      `Cannot derive the events URL from "${u.origin}${u.pathname}": expected a path ending in /api/v1 or /api. Set the events URL explicitly.`,
    );
  }
  u.search = "";
  u.hash = "";
  u.pathname = `${path}/`;
  return u.toString();
}

export interface EventsUrlCheck {
  ok: boolean;
  problem?: "invalid_url" | "v1_suffix" | "not_api_suffix";
  /** A corrected URL when one can be derived. */
  suggested?: string;
  message: string;
}

const CLOUD_EVENTS_HOST = "events.api.flagsmith.com";

/**
 * Check an SDK `eventsApiUrl` value. OK: ends in `/api/` (self-hosted), or the Flagsmith Cloud events host.
 * `/api/v1/` is the classic mistake (-> `/api/v1/v1/events`, 404).
 */
export function checkEventsUrl(eventsUrl: string): EventsUrlCheck {
  let u: URL;
  try {
    u = parseHttpUrl(eventsUrl, "eventsApiUrl");
  } catch {
    return { ok: false, problem: "invalid_url", message: "events URL is not a valid http(s) URL" };
  }
  const path = u.pathname.replace(/\/+$/, "");
  if (u.hostname === CLOUD_EVENTS_HOST && path === "") {
    return { ok: true, message: "Flagsmith Cloud events endpoint" };
  }
  if (path.endsWith("/api/v1")) {
    const suggested = `${u.origin}${path.slice(0, -"/v1".length)}/`;
    return {
      ok: false,
      problem: "v1_suffix",
      suggested,
      message: `events URL ends in /api/v1/: SDKs append v1/events, which would post to ${path}/v1/events (404). Use ${suggested}`,
    };
  }
  if (path.endsWith("/api")) return { ok: true, message: "events URL ends in /api/" };
  return {
    ok: false,
    problem: "not_api_suffix",
    message: "events URL for self-hosted Flagsmith must end in /api/ (SDKs append v1/events)",
  };
}
