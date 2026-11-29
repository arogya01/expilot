import { serve } from "@hono/node-server";
import type { Clock } from "@expilot/contracts";
import { RESULTS_REFRESH_COOLDOWN_SECONDS } from "@expilot/contracts";
import { Hono } from "hono";
import { createAdminRoutes, type AdminContext } from "./admin-routes.js";
import { createSystemClock } from "./clock.js";
import { ApiError } from "./http.js";
import { createSdkRoutes } from "./sdk-routes.js";
import { MockState } from "./store.js";
import type { MockFlagsmithOptions } from "./types.js";

export type { MockFlagsmithOptions } from "./types.js";
export { MockState } from "./store.js";
export { createManualClock, createSystemClock, type ManualClock } from "./clock.js";
export { normalCdf, flagsmithInference } from "./normal.js";
export { validateEvent } from "./sdk-routes.js";

export interface MockFlagsmithHandle {
  /** Origin, e.g. http://127.0.0.1:41234 */
  url: string;
  /** Ends with `/api/v1/` (Admin API and SDK `apiUrl`). */
  apiUrl: string;
  /** Ends with `/api/` (SDK `eventProcessorConfig.eventsApiUrl`; SDKs append `v1/events`). */
  eventsApiUrl: string;
  /** Client-side environment key (the `{env}` path segment and SDK key). */
  environmentKey: string;
  /** `ser.*` key, also accepted by the SDK endpoints. */
  serverKey: string;
  orgApiKey: string;
  projectId: number;
  /** In-memory state for assertions in tests. */
  state: MockState;
  close(): Promise<void>;
  /** Alias of close(). */
  stop(): Promise<void>;
  /** Drop all features, metrics, experiments, events (re-seeds the warehouse connection if enabled). */
  reset(): void;
}

export function createMockApp(state: MockState, options: AdminContext["options"], serverKey: string): Hono {
  const ctx = { state, options };
  const app = new Hono();
  app.route("/", createAdminRoutes(ctx));
  app.route("/", createSdkRoutes({ ...ctx, serverKey }));
  app.notFound((c) => c.json({ detail: "Not found." }, 404));
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      for (const [name, value] of Object.entries(err.headers)) c.header(name, value);
      return c.json(err.body as Record<string, unknown>, err.status);
    }
    return c.json({ detail: `Mock server error: ${err.message}` }, 500);
  });
  return app;
}

export async function startMockFlagsmith(opts: MockFlagsmithOptions = {}): Promise<MockFlagsmithHandle> {
  const clock: Clock = opts.clock ?? createSystemClock();
  const seed = opts.seedWarehouseConnection ?? true;
  const serverKey = opts.serverKey ?? "ser.mock-server-key";
  const options: AdminContext["options"] = {
    environmentKey: opts.environmentKey ?? "mock-environment-key",
    orgApiKey: opts.orgApiKey ?? "mock-org-api-key",
    projectId: opts.projectId ?? 1,
    cooldownSeconds: opts.cooldownSeconds ?? RESULTS_REFRESH_COOLDOWN_SECONDS,
    computeDelayMs: opts.computeDelayMs ?? 0,
    experimentationEnabled: opts.experimentationEnabled ?? true,
    mvOptionsListShape: opts.mvOptionsListShape ?? "array",
    validateEventTimestamps: opts.validateEventTimestamps ?? true,
    reverseResultsMetrics: opts.reverseResultsMetrics ?? false,
  };
  const state = new MockState(clock);
  if (seed) state.seedWarehouse();
  const app = createMockApp(state, options, serverKey);

  const host = opts.host ?? "127.0.0.1";
  const server = serve({ fetch: app.fetch, port: opts.port ?? 0, hostname: host });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock-flagsmith: could not determine listening port");
  const url = `http://${host}:${address.port}`;

  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets from the SDK would otherwise hold close() open.
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    });
    return closed;
  };

  return {
    url,
    apiUrl: `${url}/api/v1/`,
    eventsApiUrl: `${url}/api/`,
    environmentKey: options.environmentKey,
    serverKey,
    orgApiKey: options.orgApiKey,
    projectId: options.projectId,
    state,
    close,
    stop: close,
    reset: () => {
      state.reset();
      if (seed) state.seedWarehouse();
    },
  };
}
