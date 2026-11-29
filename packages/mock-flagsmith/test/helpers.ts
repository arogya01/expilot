import type { Clock } from "@expilot/contracts";
import { startMockFlagsmith, type MockFlagsmithHandle, type MockFlagsmithOptions } from "../src/index.js";

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
  text: string;
}

/** Thin fetch wrapper for the Admin API (Authorization: Api-Key). */
export function adminClient(h: MockFlagsmithHandle, overrides: { key?: string | null } = {}) {
  const key = overrides.key === undefined ? h.orgApiKey : overrides.key;
  const env = `${h.url}/api/v1/environments/${h.environmentKey}`;
  const project = `${h.url}/api/v1/projects/${h.projectId}`;
  async function call<T = any>(method: string, url: string, body?: unknown): Promise<Reply<T>> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers["authorization"] = `Api-Key ${key}`;
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed as T, headers: res.headers, text };
  }
  return {
    env: (path: string) => `${env}/${path}`,
    project: (path: string) => `${project}/${path}`,
    get: <T = any>(url: string) => call<T>("GET", url),
    post: <T = any>(url: string, body?: unknown) => call<T>("POST", url, body),
    patch: <T = any>(url: string, body?: unknown) => call<T>("PATCH", url, body),
    del: <T = any>(url: string) => call<T>("DELETE", url),
  };
}
export type Admin = ReturnType<typeof adminClient>;

export interface Seeded {
  featureId: number;
  featureName: string;
  buyNowId: number;
  oneClickId: number | null;
  primaryMetricId: number;
  guardrailMetricId: number;
  experimentId: number;
}

/** Create flag + variants + metrics + experiment the way ExPilot will (list-then-create is the caller's job). */
export async function seedExperiment(
  h: MockFlagsmithHandle,
  opts: { rolloutPercentage?: number; weights?: { buy_now: number; one_click?: number }; start?: boolean; featureName?: string } = {},
): Promise<Seeded> {
  const a = adminClient(h);
  const featureName = opts.featureName ?? "checkout_cta_copy";
  const feature = await a.post(a.project("features/"), { name: featureName, initial_value: "Checkout", default_enabled: true });
  if (feature.status !== 201) throw new Error(`feature create failed: ${feature.text}`);
  const mk = async (key: string, value: string) => {
    const r = await a.post(a.project(`features/${feature.body.id}/mv-options/`), {
      feature: feature.body.id,
      type: "unicode",
      string_value: value,
      key,
      default_percentage_allocation: 0,
    });
    if (r.status !== 201) throw new Error(`mv option failed: ${r.text}`);
    return r.body.id as number;
  };
  const buyNowId = await mk("buy_now", "Buy now");
  const weights = opts.weights ?? { buy_now: 50 };
  const oneClickId = weights.one_click !== undefined ? await mk("one_click", "One click") : null;
  const primary = await a.post(a.env("experiment-metrics/"), {
    name: "checkout_completed",
    aggregation: "occurrence",
    direction: "up",
    definition: { version: 1, event: "checkout_completed" },
  });
  const guardrail = await a.post(a.env("experiment-metrics/"), {
    name: "refund_requested",
    aggregation: "occurrence",
    direction: "down",
    definition: { version: 1, event: "refund_requested" },
  });
  const mvValues = [{ multivariate_feature_option: buyNowId, percentage_allocation: weights.buy_now }];
  if (oneClickId !== null) mvValues.push({ multivariate_feature_option: oneClickId, percentage_allocation: weights.one_click ?? 0 });
  const experiment = await a.post(a.env("experiments/"), {
    feature: feature.body.id,
    name: featureName,
    hypothesis: "A clearer CTA lifts checkout completion",
    metrics: [
      { metric: primary.body.id, expected_direction: "increase" },
      { metric: guardrail.body.id, expected_direction: "not_increase" },
    ],
    experiment_rollout: {
      enabled: false,
      rollout_percentage: opts.rolloutPercentage ?? 100,
      feature_state_value: { type: "string", value: "Checkout" },
      multivariate_feature_state_values: mvValues,
    },
  });
  if (experiment.status !== 201) throw new Error(`experiment create failed: ${experiment.text}`);
  if (opts.start ?? true) {
    const started = await a.post(a.env(`experiments/${experiment.body.id}/start/`));
    if (started.status !== 200) throw new Error(`start failed: ${started.text}`);
  }
  return {
    featureId: feature.body.id,
    featureName,
    buyNowId,
    oneClickId,
    primaryMetricId: primary.body.id,
    guardrailMetricId: guardrail.body.id,
    experimentId: experiment.body.id,
  };
}

export interface RawEvent {
  event: string;
  feature_name?: string | null;
  identifier?: string | null;
  value?: string | number | null;
  timestamp: number;
  traits?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

export async function postEvents(h: MockFlagsmithHandle, events: unknown, path = "/api/v1/events", key: string | null = h.environmentKey) {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (key !== null) headers["x-environment-key"] = key;
  const res = await fetch(`${h.url}${path}`, { method: "POST", headers, body: JSON.stringify({ events }) });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status, body, text };
}

export async function identities(h: MockFlagsmithHandle, identifier: string, traits: Array<{ trait_key: string; trait_value: unknown }> = []) {
  const res = await fetch(`${h.url}/api/v1/identities/`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-environment-key": h.environmentKey },
    body: JSON.stringify({ identifier, traits }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

export async function withMock<T>(opts: MockFlagsmithOptions, fn: (h: MockFlagsmithHandle) => Promise<T>): Promise<T> {
  const h = await startMockFlagsmith(opts);
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

export const silentLogger = (() => {
  const noop = () => undefined;
  const logger: Record<string, unknown> = { level: "silent" };
  for (const m of ["fatal", "error", "warn", "info", "debug", "trace"]) logger[m] = noop;
  logger["child"] = () => logger;
  return logger as never;
})();

export function clockAt(clock: Clock): number {
  return clock.now().getTime();
}
