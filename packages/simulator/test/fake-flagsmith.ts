import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SimulationTarget } from "@expilot/contracts";

/** Minimal server speaking only what the real SDK needs: POST identities/ and POST events. */
export interface RecordedEvent {
  event: string;
  identifier: string | null;
  traits?: Record<string, unknown> | null;
  value?: unknown;
}

export interface FakeFlagsmith {
  target: SimulationTarget;
  events: RecordedEvent[];
  identityRequests: { identifier: string; traits: Record<string, unknown> }[];
  eventHeaders: Record<string, string | string[] | undefined>[];
  maxInFlightIdentities: number;
  variantOf(identifier: string): string;
  close(): Promise<void>;
}

const ENV_KEY = "fake-env-key";

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export async function startFake(opts: {
  featureName: string;
  /** variant key -> percent weight, summing to 100. */
  weights: Record<string, number>;
  /** When false the experiment is not running: no metadata is emitted. */
  running?: boolean;
  /** Simulated server latency per identities call. */
  latencyMs?: number;
}): Promise<FakeFlagsmith> {
  const running = opts.running ?? true;
  const entries = Object.entries(opts.weights);
  const variantOf = (identifier: string): string => {
    const h = createHash("sha256").update(`${opts.featureName}:${identifier}`).digest().readUInt32BE(0);
    const pct = (h / 4294967296) * 100;
    let acc = 0;
    for (const [k, w] of entries) {
      acc += w;
      if (pct < acc) return k;
    }
    return entries[entries.length - 1]![0];
  };

  const state: FakeFlagsmith = {
    target: { apiUrl: "", eventsApiUrl: "", environmentKey: ENV_KEY },
    events: [],
    identityRequests: [],
    eventHeaders: [],
    maxInFlightIdentities: 0,
    variantOf,
    close: async () => undefined,
  };
  let inFlight = 0;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/api/v1/identities/") {
        inFlight += 1;
        state.maxInFlightIdentities = Math.max(state.maxInFlightIdentities, inFlight);
        try {
          const body = (await readJson(req)) as { identifier: string; traits?: { trait_key: string; trait_value: unknown }[] };
          const traits = Object.fromEntries((body.traits ?? []).map((t) => [t.trait_key, t.trait_value]));
          state.identityRequests.push({ identifier: body.identifier, traits });
          if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
          const variant = variantOf(body.identifier);
          const flag: Record<string, unknown> = {
            feature: { id: 1, name: opts.featureName },
            enabled: true,
            feature_state_value: variant,
            variant,
          };
          if (running) flag.metadata = { experiment: { id: 7, name: "exp", in_experiment: true } };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ identifier: body.identifier, traits: [], flags: [flag] }));
        } finally {
          inFlight -= 1;
        }
        return;
      }
      if (req.method === "POST" && url === "/api/v1/events") {
        const body = (await readJson(req)) as { events: RecordedEvent[] };
        state.eventHeaders.push(req.headers);
        state.events.push(...body.events);
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("{}");
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  state.target = {
    apiUrl: `http://127.0.0.1:${port}/api/v1/`,
    eventsApiUrl: `http://127.0.0.1:${port}/api/`,
    environmentKey: ENV_KEY,
  };
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
