import { readFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { userInfo } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  ApprovalError,
  CleanupResultSchema,
  DecisionConflictError,
  EffectSchema,
  PreflightBlockedError,
  RESULTS_REFRESH_COOLDOWN_SECONDS,
  type ApprovalIssuer,
  type ExpilotConfig,
  type ExpilotServices,
  type ExperimentStore,
} from "@expilot/contracts";
import { HttpError, toErrorResponse } from "./errors.js";

/**
 * What the console needs from @expilot/agent's Runtime. `human.issuer` is the ONLY approval minting capability and
 * it is used in exactly two routes (launch, close), each after validating a typed confirmation from the POST body.
 */
export interface ConsoleRuntime {
  services: ExpilotServices;
  human: { issuer: ApprovalIssuer };
  config: Pick<ExpilotConfig, "flagsmith" | "llm">;
  store?: Pick<ExperimentStore, "pathFor">;
}

export interface ConsoleAppOptions {
  runtime: ConsoleRuntime;
  /** CSRF token required (header) on every /api request except /api/health. Injected into index.html, which is only served to a logged-in session. */
  csrfToken: string;
  /**
   * One-time login code. The server prints a login URL containing it on startup; `GET /login?code=` exchanges it ONCE for an
   * HttpOnly SameSite=Strict session cookie. Without that cookie nothing but /login and /api/health answers, so a script that
   * merely reaches the port cannot read the CSRF token out of index.html and drive the gates.
   */
  loginCode: string;
  /**
   * "console" (default): launch and close can be approved from this page. "cli-only": the console is read-only for gates; they
   * must be approved by a human at a terminal (`expilot launch|close`), which needs a TTY.
   */
  gates?: "console" | "cli-only";
  /** The approver recorded on every approval minted here. Server-side identity only: a client-supplied name is ignored. */
  defaultApprover?: string;
  /** Path of the bundled demo repo, offered by the "demo" button together with the demo hypothesis. */
  demoRepo?: string;
  /** Directory of the built SPA (vite build output). Omit to serve the API only. */
  webRoot?: string;
  /** Shown as a one-click example in the "new experiment" form. */
  demoHypothesis?: string;
  /** Extra hostnames accepted in the Host header (default: localhost, 127.0.0.1, [::1]). */
  allowedHostnames?: string[];
}

export const TOKEN_HEADER = "x-expilot-token";
export const SESSION_COOKIE = "expilot_session";
const SESSION_MAX_AGE_SECONDS = 8 * 3600;
const KEY_RE = /^[-a-zA-Z0-9_]{1,100}$/;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

// `approvedBy` is deliberately NOT accepted: the approver is the server's identity, never client-supplied text.
const LaunchBody = z.object({ typedConfirmation: z.string().min(1, "typedConfirmation is required") });
const CloseBody = z.object({
  chosenKey: z.string().min(1),
  typedConfirmation: z.string().min(1, "typedConfirmation is required"),
  overrideReason: z.string().optional(),
});
const PlanBody = z.object({
  hypothesis: z.string().trim().min(10, "describe the hypothesis in at least 10 characters"),
  repoPath: z.string().trim().min(1).optional(),
  experimentKey: z.string().regex(KEY_RE).optional(),
  preset: z.enum(["demo-small"]).optional(),
});
const SimulateBody = z.object({
  users: z.number().int().min(1).max(50_000),
  effects: z.array(EffectSchema).max(10),
  seed: z.number().int().optional(),
  /** Required only against live Flagsmith: the experiment key, typed by the human. */
  typedConfirmation: z.string().optional(),
});
const ReadoutBody = z.object({ refresh: z.boolean().optional(), waitForFresh: z.boolean().optional() });
const CleanupBody = z.object({ chosenKey: z.string().min(1) });

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i !== -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function defaultApproverName(): string {
  try {
    return userInfo().username || "console-user";
  } catch {
    return "console-user";
  }
}

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  // Requiring application/json forces a CORS preflight for cross-origin pages (text/plain "simple" posts are refused).
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "BAD_JSON", "Request body is not valid JSON");
  }
  return schema.parse(raw);
}

function keyParam(c: Context): string {
  const key = c.req.param("key") ?? "";
  if (!KEY_RE.test(key)) throw new HttpError(400, "BAD_KEY", "Invalid experiment key");
  return key;
}

export function createConsoleApp(options: ConsoleAppOptions): Hono {
  const { runtime, csrfToken } = options;
  const { services } = runtime;
  const hosts = new Set([...LOOPBACK, ...(options.allowedHostnames ?? [])]);
  const approver = options.defaultApprover?.trim() || defaultApproverName();
  const gatesOpen = (options.gates ?? "console") === "console";
  const sessions = new Set<string>();
  let loginCodeUsed = false;
  const app = new Hono();
  const hasSession = (c: Context): boolean => {
    const id = cookieValue(c.req.header("cookie"), SESSION_COOKIE);
    return id !== undefined && sessions.has(id);
  };
  const requireGatesOpen = (): void => {
    if (!gatesOpen) {
      throw new HttpError(403, "GATES_CLI_ONLY", "This console runs with gates disabled: approve launch, close and live simulation at a terminal with `expilot launch|close|simulate`.");
    }
  };

  app.onError((err, c) => {
    const { status, body } = toErrorResponse(err);
    if (status >= 500) console.error("[console]", err);
    return c.json(body, status);
  });

  // DNS-rebinding defence: only answer requests addressed to a loopback (or explicitly allowed) host name.
  app.use("*", async (c, next) => {
    if (!hosts.has(new URL(c.req.url).hostname)) throw new HttpError(403, "BAD_HOST", "Unexpected Host header");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
  });

  // One-time login: exchange the code printed on the server terminal for an HttpOnly session cookie.
  app.get("/login", (c) => {
    const code = c.req.query("code") ?? "";
    if (loginCodeUsed || !safeEqual(code, options.loginCode)) {
      return c.text("Invalid or already used login code. Restart the console to get a new login URL.", 403);
    }
    loginCodeUsed = true;
    const id = randomBytes(24).toString("hex");
    sessions.add(id);
    c.header("Set-Cookie", `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`);
    return c.redirect("/", 302);
  });

  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/health") return next();
    if (!hasSession(c)) throw new HttpError(401, "NO_SESSION", "Not logged in: open the login URL printed where the console was started.");
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== "null" && new URL(origin).host !== new URL(c.req.url).host) {
      throw new HttpError(403, "BAD_ORIGIN", "Cross-origin request refused");
    }
    if (origin === "null") throw new HttpError(403, "BAD_ORIGIN", "Cross-origin request refused");
    const token = c.req.header(TOKEN_HEADER);
    if (token === undefined || !safeEqual(token, csrfToken)) throw new HttpError(403, "BAD_TOKEN", "Missing or invalid console token");
    await next();
  });

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      flagsmith: runtime.config.flagsmith,
      llm: runtime.config.llm,
      cooldownSeconds: RESULTS_REFRESH_COOLDOWN_SECONDS,
      demoHypothesis: options.demoHypothesis ?? null,
      demoRepo: options.demoRepo ?? null,
      approver,
      gates: gatesOpen ? "console" : "cli-only",
    }),
  );

  // ---- experiments ----------------------------------------------------------------------------------------------
  app.get("/api/experiments", async (c) => c.json(await services.list()));
  app.post("/api/experiments", async (c) => {
    const input = await readJson(c, PlanBody);
    return c.json(await services.plan(input), 201);
  });
  app.get("/api/experiments/:key", async (c) => c.json(await services.get(keyParam(c))));

  // ---- launch (Gate 1) ------------------------------------------------------------------------------------------
  app.get("/api/experiments/:key/preflight", async (c) => c.json(await services.preflight(keyParam(c))));
  app.get("/api/experiments/:key/launch-dossier", async (c) => c.json(await services.prepareLaunch(keyParam(c))));
  app.post("/api/experiments/:key/launch", async (c) => {
    const key = keyParam(c);
    requireGatesOpen();
    const body = await readJson(c, LaunchBody);
    // The gate is rebuilt server-side; the browser never supplies it. Nothing is minted unless the typed text matches.
    const dossier = await services.prepareLaunch(key);
    if (dossier.gate === null) {
      throw new PreflightBlockedError(dossier.preflight.checks.filter((k) => k.blocking && k.status === "fail").map((k) => k.id));
    }
    const approvals = runtime.human.issuer.issue({
      request: dossier.gate,
      typedConfirmation: body.typedConfirmation,
      approvedBy: approver,
      channel: "console",
    });
    return c.json(await services.launch(key, approvals));
  });

  // ---- traffic + readout ----------------------------------------------------------------------------------------
  app.post("/api/experiments/:key/simulate", async (c) => {
    const key = keyParam(c);
    const body = await readJson(c, SimulateBody);
    // Against live Flagsmith this sends synthetic traffic into a real environment: a typed gate, never silent.
    const dossier = await services.prepareSimulate(key);
    let approvals;
    if (dossier.required && dossier.gate) {
      requireGatesOpen();
      if (!body.typedConfirmation) throw new ApprovalError("missing", `Simulating into live Flagsmith needs the experiment key typed as confirmation (${key})`);
      approvals = runtime.human.issuer.issue({ request: dossier.gate, typedConfirmation: body.typedConfirmation, approvedBy: approver, channel: "console" });
    }
    return c.json(
      await services.simulate({ experimentKey: key, users: body.users, effects: body.effects, ...(body.seed === undefined ? {} : { seed: body.seed }), ...(approvals ? { approvals } : {}) }),
    );
  });
  app.post("/api/experiments/:key/readout", async (c) => {
    const key = keyParam(c);
    const body = await readJson(c, ReadoutBody);
    return c.json(await services.readout(key, body));
  });
  app.get("/api/experiments/:key/memo", async (c) => c.json(await services.memo(keyParam(c))));

  // ---- close (Gate 2) -------------------------------------------------------------------------------------------
  app.get("/api/experiments/:key/close-dossier", async (c) => {
    const key = keyParam(c);
    const chosen = c.req.query("chosen") ?? "";
    if (!KEY_RE.test(chosen)) throw new HttpError(400, "BAD_KEY", "chosen must be a variation key");
    return c.json(await services.prepareClose(key, chosen));
  });
  app.post("/api/experiments/:key/close", async (c) => {
    const key = keyParam(c);
    requireGatesOpen();
    const body = await readJson(c, CloseBody);
    const { prereg } = await services.get(key);
    const valid = ["control", ...prereg.body.variations.map((v) => v.key)];
    if (!valid.includes(body.chosenKey)) throw new HttpError(400, "BAD_CHOICE", `chosenKey must be one of: ${valid.join(", ")}`);
    // The human types the variation they are rolling out. Anything else is not a confirmation.
    if (body.typedConfirmation !== body.chosenKey) {
      throw new ApprovalError("confirmation_mismatch", `Type the variation key ${JSON.stringify(body.chosenKey)} exactly to confirm`);
    }
    const dossier = await services.prepareClose(key, body.chosenKey);
    const reason = body.overrideReason?.trim();
    const needsReason = dossier.requiresOverride || body.typedConfirmation !== dossier.gate.expectedConfirmation;
    if (needsReason && !reason) {
      throw new DecisionConflictError(
        `Choosing ${JSON.stringify(body.chosenKey)} contradicts the ${dossier.decision.kind} decision (allowed: ${dossier.decision.allowedCloseKeys.join(", ") || "none"}); an override reason is required`,
      );
    }
    const approvals = runtime.human.issuer.issue({
      request: dossier.gate,
      typedConfirmation: body.typedConfirmation,
      approvedBy: approver,
      channel: "console",
      ...(needsReason && reason ? { overrideReason: reason } : {}),
    });
    return c.json(await services.close(key, body.chosenKey, approvals));
  });

  // ---- cleanup patch (never applied) ----------------------------------------------------------------------------
  app.post("/api/experiments/:key/cleanup", async (c) => {
    const key = keyParam(c);
    const body = await readJson(c, CleanupBody);
    return c.json(await services.cleanup(key, body.chosenKey));
  });
  app.get("/api/experiments/:key/cleanup", async (c) => {
    const key = keyParam(c);
    const store = runtime.store;
    if (!store) return c.json({ result: null, patch: null });
    try {
      const json = JSON.parse(await readFile(store.pathFor(key, "cleanup.json"), "utf8")) as unknown;
      const parsed = CleanupResultSchema.safeParse(json);
      if (parsed.success) return c.json({ result: parsed.data, patch: parsed.data.patch });
    } catch {
      /* fall through to the bare patch */
    }
    try {
      return c.json({ result: null, patch: await readFile(store.pathFor(key, "cleanup.patch"), "utf8") });
    } catch {
      return c.json({ result: null, patch: null });
    }
  });

  // ---- audit ----------------------------------------------------------------------------------------------------
  app.get("/api/experiments/:key/audit", async (c) => {
    const key = keyParam(c);
    const [events, verification] = await Promise.all([services.audit(key), services.auditVerify(key)]);
    return c.json({ events, verification });
  });

  app.all("/api/*", (c) => c.json({ error: { code: "NOT_FOUND", message: "No such API route" } }, 404));

  // ---- SPA ------------------------------------------------------------------------------------------------------
  const webRoot = options.webRoot;
  if (webRoot !== undefined) {
    const serveIndex = async (c: Context): Promise<Response> => {
      try {
        const html = (await readFile(join(webRoot, "index.html"), "utf8")).replaceAll("__EXPILOT_TOKEN__", csrfToken);
        return c.html(html);
      } catch {
        return c.text("The console UI is not built. Run: npm run build -w @expilot/console", 503);
      }
    };
    app.get("*", async (c) => {
      // index.html carries the CSRF token, so nothing of the UI is served without the login session.
      if (!hasSession(c)) {
        return c.text("ExPilot console: not logged in. Open the login URL printed in the terminal where the console was started.", 401);
      }
      const rel = normalize(decodeURIComponent(c.req.path)).replace(/^[/\\]+/, "");
      if (rel === "" || rel === "index.html") return serveIndex(c);
      const full = join(webRoot, rel);
      if (!full.startsWith(webRoot + sep)) return c.text("Forbidden", 403);
      try {
        const data = await readFile(full);
        return new Response(new Uint8Array(data), { headers: { "Content-Type": MIME[extname(full)] ?? "application/octet-stream" } });
      } catch {
        return extname(rel) === "" ? serveIndex(c) : c.text("Not found", 404);
      }
    });
  }
  return app;
}
