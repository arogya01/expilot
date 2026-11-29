import {
  ApprovalError,
  PreregBodySchema,
  type Approval,
  type ApprovalAction,
  type ApprovalGuard,
  type AuditEvent,
  type AuditInput,
  type AuditSink,
  type Clock,
  type PreregBody,
} from "@expilot/contracts";

export const TARGET = "checkout_cta_copy";
export const HASH = "a".repeat(64);
export const ORG_KEY = "org-secret-key-1234567890";
export const ENV_KEY = "ENVKEY_public_abcdef";
export const API_URL = "http://flagsmith.test/api/v1/";

export function makeClock(startIso = "2026-11-26T00:00:00.000Z") {
  let t = Date.parse(startIso);
  const sleeps: number[] = [];
  const clock: Clock & { sleeps: number[]; advance(ms: number): void } = {
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
    advance: (ms) => {
      t += ms;
    },
  };
  return clock;
}

export function makeAudit() {
  const events: AuditInput[] = [];
  const sink: AuditSink & { events: AuditInput[] } = {
    events,
    append: async (input) => {
      events.push(input);
      return { ...input, seq: events.length - 1, ts: "2026-11-26T00:00:00.000Z", prevHash: HASH, hash: HASH } as AuditEvent;
    },
  };
  return sink;
}

/** Mirrors the real ApprovalGuard contract: presence, signature, nonce single-use, action, target, hash, TTL. */
export function makeGuard() {
  const used = new Set<string>();
  const guard: ApprovalGuard & { used: Set<string> } = {
    used,
    consume(approval, expected, clock) {
      if (!approval) throw new ApprovalError("missing");
      if (approval.signature === "0".repeat(64)) throw new ApprovalError("bad_signature");
      if (used.has(approval.nonce)) throw new ApprovalError("nonce_reused");
      if (approval.action !== expected.action) throw new ApprovalError("action_mismatch");
      if (approval.target !== expected.target) throw new ApprovalError("target_mismatch");
      if (approval.preregHash !== expected.preregHash) throw new ApprovalError("prereg_hash_mismatch");
      if (Date.parse(approval.issuedAt) + approval.ttlSeconds * 1000 < clock.now().getTime()) throw new ApprovalError("expired");
      used.add(approval.nonce);
    },
  };
  return guard;
}

let nonceCounter = 0;
export function approval(action: ApprovalAction, over: Partial<Approval> = {}): Approval {
  nonceCounter += 1;
  return {
    nonce: `nonce-${String(nonceCounter).padStart(16, "0")}`,
    action,
    target: TARGET,
    preregHash: HASH,
    gate: "gate1_launch",
    approvedBy: "tester",
    channel: "cli",
    typedConfirmation: TARGET,
    issuedAt: "2026-11-26T00:00:00.000Z",
    ttlSeconds: 3600,
    signature: "b".repeat(64),
    ...over,
  };
}

export function preregBody(over: Record<string, unknown> = {}): PreregBody {
  return PreregBodySchema.parse({
    schemaVersion: 1,
    experimentKey: TARGET,
    hypothesis: "A clearer CTA lifts checkout completion",
    flagKey: TARGET,
    control: { key: "control", value: { type: "string", value: "Checkout" } },
    variations: [{ key: "buy_now", value: { type: "string", value: "Buy now" }, weight: 50 }],
    primaryMetric: {
      metric: { name: "Checkout completed", aggregation: "occurrence", direction: "up", event: "checkout_completed" },
      expectedDirection: "increase",
    },
    guardrails: [
      {
        metric: { name: "Refund requested", aggregation: "occurrence", direction: "down", event: "refund_requested" },
        expectedDirection: "not_increase",
        tolerance: 0.05,
      },
    ],
    baselineRate: 0.11,
    mde: 0.1,
    sampleSize: { method: "two-proportion-z", alpha: 0.05, power: 0.8, baselineRate: 0.11, mde: 0.1, perArm: 14000, total: 28000 },
    minIdentitiesPerArm: 14000,
    maxIdentitiesPerArm: 28000,
    minDurationHours: 168,
    stoppingRules: {},
    ...over,
  });
}

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  /** pathname after the API base, e.g. "environments/ENV/experiments/3/". */
  path: string;
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

export type StubHandler = (req: RecordedRequest, callIndex: number) => Response | Promise<Response>;

export function stubFetch(handler: StubHandler) {
  const calls: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      url,
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      path: url.pathname.replace(/^\/api\/v1\//, ""),
    };
    calls.push(req);
    return handler(req, calls.length - 1);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

// ---------------------------------------------------------------------------
// a tiny stateful Flagsmith for ensure* tests
// ---------------------------------------------------------------------------

interface FakeOptions {
  /** Return metrics in reverse attach order from GET experiments/{id}/ (simulates "no ordering guarantee"). */
  reverseMetricOrder?: boolean;
}

type Obj = Record<string, unknown>;

export function fakeFlagsmith(options: FakeOptions = {}) {
  const state = {
    warehouses: [] as Obj[],
    features: [] as Obj[],
    mv: [] as Obj[],
    metrics: [] as Obj[],
    experiments: [] as Obj[],
    nextId: 100,
  };
  const id = () => state.nextId++;
  const posts: RecordedRequest[] = [];

  const handler: StubHandler = (req) => {
    const p = req.path;
    const q = req.url.searchParams;
    let m: RegExpMatchArray | null;
    if (req.method === "POST") posts.push(req);

    if (/^environments\/[^/]+\/warehouse-connections\/$/.test(p)) {
      if (req.method === "GET") return jsonResponse(200, state.warehouses);
      const w = { id: id(), status: "connected", name: "wh", ...(req.body as Obj) };
      state.warehouses.push(w);
      return jsonResponse(201, w);
    }
    if (/^projects\/\d+\/features\/$/.test(p)) {
      if (req.method === "GET") {
        const s = q.get("search") ?? "";
        const results = state.features.filter((f) => String(f["name"]).includes(s));
        return jsonResponse(200, { count: results.length, next: null, previous: null, results });
      }
      const f = { id: id(), type: "STANDARD", ...(req.body as Obj) };
      state.features.push(f);
      return jsonResponse(201, f);
    }
    if ((m = p.match(/^projects\/\d+\/features\/(\d+)\/mv-options\/$/))) {
      const fid = Number(m[1]);
      if (req.method === "GET") return jsonResponse(200, state.mv.filter((o) => o["feature"] === fid));
      const o = { id: id(), uuid: "u", feature: fid, ...(req.body as Obj) };
      state.mv.push(o);
      return jsonResponse(201, o);
    }
    if (/^environments\/[^/]+\/experiment-metrics\/$/.test(p)) {
      if (req.method === "GET") {
        const s = q.get("q") ?? "";
        const results = state.metrics.filter((x) => String(x["name"]).includes(s));
        return jsonResponse(200, { count: results.length, next: null, previous: null, results });
      }
      const x = { id: id(), ...(req.body as Obj) };
      state.metrics.push(x);
      return jsonResponse(201, x);
    }
    if (/^environments\/[^/]+\/experiments\/$/.test(p)) {
      if (req.method === "GET") {
        const statuses = q.getAll("status");
        const results = state.experiments
          .filter((e) => statuses.length === 0 || statuses.includes(String(e["status"])))
          .map((e) => summary(e));
        return jsonResponse(200, { count: results.length, next: null, previous: null, results });
      }
      const body = req.body as Obj;
      const metrics = (body["metrics"] as Obj[]).map((x) => {
        const metric = state.metrics.find((mm) => mm["id"] === x["metric"]) as Obj;
        return { id: id(), metric: x["metric"], metric_name: metric["name"], aggregation: metric["aggregation"], direction: metric["direction"], expected_direction: x["expected_direction"] };
      });
      const e: Obj = { id: id(), feature: body["feature"], name: body["name"], hypothesis: body["hypothesis"], status: "created", metrics, rollout: body["experiment_rollout"] };
      state.experiments.push(e);
      return jsonResponse(201, summary(e));
    }
    if ((m = p.match(/^environments\/[^/]+\/experiments\/(\d+)\/$/))) {
      const e = state.experiments.find((x) => x["id"] === Number(m?.[1]));
      if (!e) return jsonResponse(404, { detail: "Not found." });
      return jsonResponse(200, detail(e));
    }
    if ((m = p.match(/^environments\/[^/]+\/experiments\/(\d+)\/start\/$/))) {
      const e = state.experiments.find((x) => x["id"] === Number(m?.[1]));
      if (!e) return jsonResponse(404, { detail: "Not found." });
      e["status"] = "running";
      return jsonResponse(200, summary(e));
    }
    return jsonResponse(404, { detail: `fake: no route ${req.method} ${p}` });
  };

  function summary(e: Obj): Obj {
    const feature = state.features.find((f) => f["id"] === e["feature"]);
    return { id: e["id"], feature: { id: e["feature"], name: feature?.["name"] }, name: e["name"], hypothesis: e["hypothesis"], status: e["status"] };
  }
  function detail(e: Obj): Obj {
    const feature = state.features.find((f) => f["id"] === e["feature"]) as Obj;
    const metrics = [...(e["metrics"] as Obj[])];
    if (options.reverseMetricOrder) metrics.reverse();
    return {
      id: e["id"],
      feature: { id: feature["id"], name: feature["name"], initial_value: feature["initial_value"], multivariate_options: state.mv.filter((o) => o["feature"] === e["feature"]) },
      name: e["name"],
      hypothesis: e["hypothesis"],
      status: e["status"],
      metrics,
      experiment_rollout: e["rollout"],
    };
  }

  return { state, posts, ...stubFetch(handler) };
}
