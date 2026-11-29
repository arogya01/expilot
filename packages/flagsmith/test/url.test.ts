import { describe, expect, it } from "vitest";
import { ContractError } from "@expilot/contracts";
import { checkEventsUrl, eventsBaseUrl, normalizeApiUrl, redactDeep, summarizeResponse } from "../src/index.js";

describe("eventsBaseUrl", () => {
  it("turns /api/v1/ into /api/ (never /api/v1/)", () => {
    expect(eventsBaseUrl("http://localhost:8000/api/v1/")).toBe("http://localhost:8000/api/");
    expect(eventsBaseUrl("http://localhost:8000/api/v1")).toBe("http://localhost:8000/api/");
    expect(eventsBaseUrl("https://x.io/flagsmith/api/v1/?a=1#h")).toBe("https://x.io/flagsmith/api/");
  });
  it("keeps /api/ and adds the trailing slash", () => {
    expect(eventsBaseUrl("http://localhost:8000/api")).toBe("http://localhost:8000/api/");
    expect(eventsBaseUrl("http://localhost:8000/api/")).toBe("http://localhost:8000/api/");
  });
  it("refuses layouts it cannot derive and invalid input", () => {
    expect(() => eventsBaseUrl("http://localhost:8000/")).toThrow(ContractError);
    expect(() => eventsBaseUrl("not a url")).toThrow(ContractError);
    expect(() => eventsBaseUrl("ftp://host/api/v1/")).toThrow(ContractError);
  });
});

describe("checkEventsUrl", () => {
  it("accepts /api/ and the Cloud events host", () => {
    expect(checkEventsUrl("http://localhost:8000/api/").ok).toBe(true);
    expect(checkEventsUrl("https://events.api.flagsmith.com/").ok).toBe(true);
  });
  it("flags /api/v1/ with a corrected suggestion (the v1/v1/events 404)", () => {
    const r = checkEventsUrl("http://localhost:8000/api/v1/");
    expect(r.ok).toBe(false);
    expect(r.problem).toBe("v1_suffix");
    expect(r.suggested).toBe("http://localhost:8000/api/");
    expect(r.message).toContain("/api/v1/v1/events");
  });
  it("flags other paths and garbage", () => {
    expect(checkEventsUrl("http://localhost:8000/").problem).toBe("not_api_suffix");
    expect(checkEventsUrl("%%%").problem).toBe("invalid_url");
  });
});

describe("normalizeApiUrl", () => {
  it("adds one trailing slash and drops query/hash", () => {
    expect(normalizeApiUrl("https://api.flagsmith.com/api/v1")).toBe("https://api.flagsmith.com/api/v1/");
    expect(normalizeApiUrl("https://api.flagsmith.com/api/v1///?x=1")).toBe("https://api.flagsmith.com/api/v1/");
  });
});

describe("redactDeep / summarizeResponse", () => {
  it("masks secret-named fields at any depth and leaves variant keys and events alone", () => {
    const out = redactDeep({ key: "buy_now", event: "x", Authorization: "Api-Key abc", nested: [{ credentials: { password: "p" }, api_key: "k" }] }) as Record<string, unknown>;
    expect(out["key"]).toBe("buy_now");
    expect(out["event"]).toBe("x");
    expect(out["Authorization"]).toBe("[REDACTED]");
    expect(JSON.stringify(out)).not.toContain('"p"');
    expect(JSON.stringify(out)).not.toContain('"k"');
  });
  it("scrubs known secret values (only if long enough to be a key) from strings", () => {
    expect(redactDeep("hello SECRETVALUE-1234 world", ["SECRETVALUE-1234"])).toBe("hello [REDACTED] world");
    expect(redactDeep("a b", ["a"])).toBe("a b");
  });
  it("summarises bodies to ids and counts", () => {
    expect(summarizeResponse({ id: 1, status: "running", name: "n", big: { a: 1 } })).toEqual({ id: 1, status: "running", name: "n" });
    expect(summarizeResponse([1, 2, 3])).toEqual({ count: 3 });
    expect(summarizeResponse({ count: 2, results: [1, 2] })).toEqual({ count: 2, resultsLength: 2 });
    expect(summarizeResponse(undefined)).toBeUndefined();
    // the results wrapper keeps freshness and per-arm counts (live-smoke F4: it used to summarise to {})
    expect(
      summarizeResponse({
        results: {
          as_of: "2026-11-26T21:56:24Z",
          last_error_at: null,
          refresh_requested_at: "2026-11-26T21:56:00Z",
          is_final: false,
          payload: { srm_p_value: null, metrics: [{ metric_id: 7, variants: { control: { n: 150, sum: 20, sum_squares: 20 }, buy_now: { n: 150, sum: 31, sum_squares: 31 } }, inference: { buy_now: { lift: 1 } } }], exposures_timeseries: { big: [1, 2, 3] } },
        },
      }),
    ).toEqual({
      results: {
        as_of: "2026-11-26T21:56:24Z",
        last_error_at: null,
        refresh_requested_at: "2026-11-26T21:56:00Z",
        is_final: false,
        srm_p_value: null,
        metrics: [{ metric_id: 7, arms: { control: { n: 150, sum: 20 }, buy_now: { n: 150, sum: 31 } } }],
      },
    });
    expect(summarizeResponse({ results: null })).toEqual({ results: null });
  });
});
