import { EXPOSURE_EVENT_NAME } from "@expilot/contracts";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AdminContext } from "./admin-routes.js";
import { evaluateFeature } from "./assignment.js";
import { ApiError, detail, parseBody } from "./http.js";
import type { StoredEvent } from "./types.js";

/** SDK-facing endpoints (contract 8.3): identities, environment flags, events ingestion. */

const MAX_BODY_BYTES = 2_097_152;
const MAX_EVENT_NAME = 256;
const MAX_VALUE_BYTES = 128 * 1024;
const MAX_TRAITS_BYTES = 32 * 1024;
const MAX_METADATA_BYTES = 8 * 1024;
const DAY_MS = 86_400_000;
const MIN_EVENT_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const MAX_EVENT_AGE_MS = 10 * DAY_MS;
const MAX_EVENT_FUTURE_MS = DAY_MS;

const IdentityBody = z.looseObject({
  identifier: z.string().min(1),
  traits: z
    .array(z.looseObject({ trait_key: z.string().min(1), trait_value: z.unknown().optional(), transient: z.boolean().nullish() }))
    .optional(),
  transient: z.boolean().optional(),
});

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate one event of a batch. Returns the row fields or a rejection message (one bad event never fails the batch). */
export function validateEvent(raw: unknown, nowMs: number, checkTimestamp: boolean): Omit<StoredEvent, "seq" | "receivedAt"> | string {
  if (!isPlainObject(raw)) return "event must be an object";
  const { event, feature_name, identifier, value, traits, metadata, timestamp } = raw;
  if (typeof event !== "string" || event.trim() === "") return "event must be a non-blank string";
  if (event.length > MAX_EVENT_NAME) return `event must be at most ${MAX_EVENT_NAME} characters`;
  if (event.startsWith("$") && event !== EXPOSURE_EVENT_NAME) return 'event names starting with "$" are reserved';
  if (feature_name !== undefined && feature_name !== null && typeof feature_name !== "string") return "feature_name must be a string";
  if (event === EXPOSURE_EVENT_NAME && (typeof feature_name !== "string" || feature_name === "")) return `${EXPOSURE_EVENT_NAME} requires feature_name`;
  if (identifier !== undefined && identifier !== null && typeof identifier !== "string") return "identifier must be a string or null";
  if (value !== undefined && value !== null && !["string", "number", "boolean"].includes(typeof value)) return "value must be a scalar or null";
  if (jsonBytes(value ?? null) > MAX_VALUE_BYTES) return "value is too large";
  if (traits !== undefined && traits !== null && !isPlainObject(traits)) return "traits must be an object";
  if (jsonBytes(traits ?? null) > MAX_TRAITS_BYTES) return "traits are too large";
  if (metadata !== undefined && metadata !== null && !isPlainObject(metadata)) return "metadata must be an object";
  if (jsonBytes(metadata ?? null) > MAX_METADATA_BYTES) return "metadata is too large";
  if (typeof timestamp !== "number" || !Number.isInteger(timestamp)) return "timestamp must be an integer (epoch milliseconds)";
  if (checkTimestamp) {
    if (timestamp < MIN_EVENT_TIMESTAMP_MS) return "timestamp is before 2020-01-01";
    if (timestamp < nowMs - MAX_EVENT_AGE_MS) return "timestamp is older than 10 days";
    if (timestamp > nowMs + MAX_EVENT_FUTURE_MS) return "timestamp is more than 24 hours in the future";
  }
  return {
    event,
    featureName: typeof feature_name === "string" ? feature_name : null,
    identifier: typeof identifier === "string" ? identifier : null,
    value: value === undefined || value === null ? null : String(value),
    traits: isPlainObject(traits) ? traits : null,
    metadata: isPlainObject(metadata) ? metadata : null,
    timestamp,
  };
}

export function createSdkRoutes(ctx: AdminContext & { serverKey: string }): Hono {
  const { state, options } = ctx;
  const app = new Hono();

  const sdkAuth: MiddlewareHandler = async (c, next) => {
    const key = c.req.header("x-environment-key");
    // A bad SDK key is 403 (derived in the contract: the auth class defines no authenticate_header).
    if (!key || (key !== options.environmentKey && key !== ctx.serverKey)) throw detail(403, "Invalid or missing environment key.");
    await next();
  };
  for (const prefix of ["/api/v1/identities", "/api/v1/flags", "/api/v1/events", "/api/v1/analytics"]) {
    app.use(prefix, sdkAuth);
    app.use(`${prefix}/*`, sdkAuth);
  }

  const identityResponse = (identifier: string) => ({
    identifier,
    traits: Object.entries(state.identities.get(identifier)?.traits ?? {}).map(([trait_key, trait_value]) => ({ trait_key, trait_value })),
    flags: state.features.map((f) => evaluateFeature(state, f, identifier)),
  });

  const identityHandler = async (c: Context) => {
    const body = await parseBody(c, IdentityBody);
    if (!body.transient) {
      const row = state.identities.get(body.identifier) ?? { identifier: body.identifier, traits: {} };
      for (const t of body.traits ?? []) {
        if (t.transient) continue;
        if (t.trait_value === null || t.trait_value === undefined) delete row.traits[t.trait_key];
        else row.traits[t.trait_key] = t.trait_value;
      }
      state.identities.set(body.identifier, row);
    }
    return c.json(identityResponse(body.identifier));
  };
  app.post("/api/v1/identities/", identityHandler);
  app.get("/api/v1/identities/", (c) => {
    const identifier = c.req.query("identifier");
    if (!identifier) throw new ApiError(400, { identifier: ["This query parameter is required."] });
    return c.json(identityResponse(identifier));
  });

  // Environment flags are identity-agnostic: control/default value, no variant, no experiment metadata.
  app.get("/api/v1/flags/", (c) =>
    c.json(
      state.features.map((f) => ({
        id: f.id * 10,
        feature: { id: f.id, name: f.name, type: f.options.length > 0 ? "MULTIVARIATE" : "STANDARD" },
        enabled: f.env.enabled,
        feature_state_value: f.initialValue,
      })),
    ),
  );

  // Flag-usage analytics (enableAnalytics): accepted and ignored.
  app.post("/api/v1/analytics/flags/", (c) => c.body(null, 200));

  const eventsHandler = async (c: Context) => {
    if (!state.hasEventsWarehouse()) throw detail(404, "This environment does not store events in Flagsmith.");
    const text = await c.req.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
      return c.text("Failed to buffer the request body: length limit exceeded", 413);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return c.json({ accepted: 0, rejected: [], error: "invalid JSON body" }, 400);
    }
    const events = isPlainObject(json) ? json["events"] : undefined;
    if (!Array.isArray(events) || events.length === 0) {
      return c.json({ accepted: 0, rejected: [], error: "events must be non-empty" }, 400);
    }
    const nowMs = state.nowMs();
    const receivedAt = state.nowIso();
    const rejected: Array<{ index: number; error: string }> = [];
    let accepted = 0;
    events.forEach((raw, index) => {
      const result = validateEvent(raw, nowMs, options.validateEventTimestamps);
      if (typeof result === "string") {
        rejected.push({ index, error: result });
        return;
      }
      state.events.push({ ...result, seq: state.events.length + 1, receivedAt });
      accepted += 1;
    });
    return c.json({ accepted, rejected }, accepted > 0 ? 202 : 400);
  };
  app.post("/api/v1/events", eventsHandler);
  app.post("/api/v1/events/", eventsHandler);

  return app;
}
