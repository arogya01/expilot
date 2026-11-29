import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Approval } from "@expilot/contracts";
import { createConsoleApp, SESSION_COOKIE, TOKEN_HEADER } from "../src/server/app.js";
import { CooldownError, KEY, LOGIN, TOKEN, WINNER, makeHarness, type Harness } from "./fixtures.js";

function setup(extra: Partial<Parameters<typeof createConsoleApp>[0]> = {}) {
  const h = makeHarness();
  const app = createConsoleApp({ runtime: h.runtime, csrfToken: TOKEN, loginCode: LOGIN, defaultApprover: "ada", ...extra });
  let cookie = "";
  /** Logs in like the browser does: exchange the one-time code for the session cookie. */
  const login = async (): Promise<string> => {
    const res = await app.request(`http://localhost:4317/login?code=${LOGIN}`);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return cookie;
  };
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    if (cookie === "") await login();
    const res = await app.request(`http://localhost:4317${path}`, {
      method,
      headers: { [TOKEN_HEADER]: TOKEN, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, json, text };
  };
  return { h, app, call, login };
}

const noMint = (h: Harness) => expect(h.issue).not.toHaveBeenCalled();

describe("request guards", () => {
  it("rejects a missing or wrong token and never touches services", async () => {
    const { h, call } = setup();
    expect((await call("GET", "/api/experiments", undefined, { [TOKEN_HEADER]: "" })).status).toBe(403);
    expect((await call("GET", "/api/experiments", undefined, { [TOKEN_HEADER]: "x".repeat(TOKEN.length) })).json.error.code).toBe("BAD_TOKEN");
    expect(h.services.list).not.toHaveBeenCalled();
  });

  it("rejects cross-origin and opaque-origin requests", async () => {
    const { call } = setup();
    const evil = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY }, { origin: "http://evil.example" });
    expect(evil.status).toBe(403);
    expect(evil.json.error.code).toBe("BAD_ORIGIN");
    expect((await call("GET", "/api/experiments", undefined, { origin: "null" })).status).toBe(403);
    expect((await call("GET", "/api/experiments", undefined, { origin: "http://localhost:4317" })).status).toBe(200);
  });

  it("rejects non-loopback Host names (DNS rebinding)", async () => {
    const { app } = setup();
    const res = await app.request("http://attacker.example/api/health");
    expect(res.status).toBe(403);
  });

  it("refuses text/plain bodies (simple cross-site posts)", async () => {
    const { h, app, login } = setup();
    const res = await app.request(`http://localhost/api/experiments/${KEY}/launch`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: TOKEN, cookie: await login(), "content-type": "text/plain" },
      body: JSON.stringify({ typedConfirmation: KEY }),
    });
    expect(res.status).toBe(415);
    noMint(h);
  });

  it("rejects malformed experiment keys before reaching services", async () => {
    const { h, call } = setup();
    expect((await call("GET", "/api/experiments/..%2Fetc")).status).toBe(400);
    expect((await call("GET", `/api/experiments/${"a".repeat(101)}`)).status).toBe(400);
    expect(h.services.get).not.toHaveBeenCalled();
  });

  it("serves health without a token and leaks no secrets", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/api/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, flagsmith: "mock", llm: "mock", cooldownSeconds: 300, approver: "ada", gates: "console" });
  });

  it("no GET route and no read route mints an approval", async () => {
    const { h, call } = setup();
    for (const p of ["", "/preflight", "/launch-dossier", "/memo", "/audit", "/cleanup", `/close-dossier?chosen=control`]) {
      await call("GET", `/api/experiments/${KEY}${p}`);
    }
    await call("GET", "/api/experiments");
    noMint(h);
  });
  it("accepts and forwards preset: demo-small when creating an experiment", async () => {
    const { h, call } = setup();
    const r = await call("POST", "/api/experiments", {
      hypothesis: "Changing checkout copy increases completed checkouts",
      repoPath: "demo/checkout-app",
      preset: "demo-small",
    });
    expect(r.status).toBe(201);
    expect(h.services.plan).toHaveBeenCalledWith({
      hypothesis: "Changing checkout copy increases completed checkouts",
      repoPath: "demo/checkout-app",
      preset: "demo-small",
    });
  });
});

describe("Gate 1: launch", () => {
  it("refuses without a typed confirmation (400) and mints nothing", async () => {
    const { h, call } = setup();
    for (const body of [{}, { typedConfirmation: "" }]) {
      const r = await call("POST", `/api/experiments/${KEY}/launch`, body);
      expect(r.status).toBe(400);
    }
    noMint(h);
    expect(h.services.launch).not.toHaveBeenCalled();
  });

  it("refuses a wrong confirmation, including case and whitespace variants", async () => {
    const { h, call } = setup();
    for (const typed of ["wrong_key", KEY.toUpperCase(), ` ${KEY}`, `${KEY} `]) {
      const r = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: typed });
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe("APPROVAL_REJECTED");
    }
    expect(h.services.launch).not.toHaveBeenCalled();
  });

  it("mints one console approval per gated action and launches on the exact flag key", async () => {
    const { h, call } = setup();
    const r = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY });
    expect(r.status).toBe(200);
    const approvals = h.services.launch.mock.calls[0]![1] as Approval[];
    expect(approvals.map((a) => a.action)).toEqual(["feature.create", "experiment.start"]);
    expect(approvals.every((a) => a.channel === "console" && a.approvedBy === "ada" && a.gate === "gate1_launch" && a.target === KEY)).toBe(true);
    expect(new Set(approvals.map((a) => a.nonce)).size).toBe(2);
  });

  it("ignores a client-supplied approver: the identity is the server's (review minor)", async () => {
    const { h, call } = setup();
    for (const claimed of ["alice", "claude-code", "grace"]) {
      await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY, approvedBy: claimed });
    }
    const all = h.services.launch.mock.calls.flatMap((c) => c[1] as Approval[]);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((a) => a.approvedBy === "ada")).toBe(true);
  });

  it("is blocked (409) when preflight left no gate, even with the right text", async () => {
    const { h, call } = setup();
    h.state.launchDossier = {
      ...h.state.launchDossier,
      gate: null,
      preflight: { experimentKey: KEY, ranAt: "", passed: false, checks: [{ id: "events_url", title: "t", status: "fail", blocking: true, detail: "d", remediation: null, evidence: [] }] },
    };
    const r = await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("PREFLIGHT_BLOCKED");
    expect(r.json.error.details.failedCheckIds).toEqual(["events_url"]);
    noMint(h);
  });
});

describe("Gate 2: close", () => {
  const close = (call: ReturnType<typeof setup>["call"], body: Record<string, unknown>) => call("POST", `/api/experiments/${KEY}/close`, body);

  it("refuses without typed confirmation", async () => {
    const { h, call } = setup();
    expect((await close(call, { chosenKey: WINNER })).status).toBe(400);
    expect((await close(call, { chosenKey: WINNER, typedConfirmation: "" })).status).toBe(400);
    noMint(h);
    expect(h.services.close).not.toHaveBeenCalled();
  });

  it("refuses when the typed text is not the chosen variation key", async () => {
    const { h, call } = setup();
    const r = await close(call, { chosenKey: WINNER, typedConfirmation: "control" });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("APPROVAL_REJECTED");
    expect((await close(call, { chosenKey: WINNER, typedConfirmation: WINNER.toUpperCase() })).status).toBe(400);
    expect(h.services.close).not.toHaveBeenCalled();
  });

  it("refuses a key that is not in the pre-registration", async () => {
    const { h, call } = setup();
    const r = await close(call, { chosenKey: "nope", typedConfirmation: "nope" });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("BAD_CHOICE");
    noMint(h);
  });

  it("refuses a choice that contradicts the decision unless an override reason is given", async () => {
    const { h, call } = setup(); // decision SHIP winner; choosing control contradicts it
    const none = await close(call, { chosenKey: "control", typedConfirmation: "control" });
    expect(none.status).toBe(409);
    expect(none.json.error.code).toBe("DECISION_CONFLICT");
    const blank = await close(call, { chosenKey: "control", typedConfirmation: "control", overrideReason: "   " });
    expect(blank.status).toBe(409);
    noMint(h);
    expect(h.services.close).not.toHaveBeenCalled();
  });

  it("accepts a contradicting choice with a reason and binds the reason into the approval", async () => {
    const { h, call } = setup();
    const r = await close(call, { chosenKey: "control", typedConfirmation: "control", overrideReason: "  legal hold on the new copy " });
    expect(r.status).toBe(200);
    const a = (h.services.close.mock.calls[0]![2] as Approval[])[0]!;
    expect(a).toMatchObject({ action: "experiment.complete", gate: "gate2_close", channel: "console", typedConfirmation: "control", overrideReason: "legal hold on the new copy" });
  });

  it("accepts the recommended choice with no override and does not attach a reason", async () => {
    const { h, call } = setup();
    const r = await close(call, { chosenKey: WINNER, typedConfirmation: WINNER, overrideReason: "ignored" });
    expect(r.status).toBe(200);
    expect((h.services.close.mock.calls[0]![2] as Approval[])[0]!.overrideReason).toBeUndefined();
  });

  it("requires an override to close while the decision is KEEP_RUNNING", async () => {
    const { h, call } = setup();
    h.state.decisionKind = "KEEP_RUNNING";
    expect((await close(call, { chosenKey: "control", typedConfirmation: "control" })).status).toBe(409);
    expect(h.services.close).not.toHaveBeenCalled();
  });

  it("close-dossier needs a valid chosen key", async () => {
    const { call } = setup();
    expect((await call("GET", `/api/experiments/${KEY}/close-dossier`)).status).toBe(400);
    expect((await call("GET", `/api/experiments/${KEY}/close-dossier?chosen=control`)).status).toBe(200);
  });
});

describe("error mapping", () => {
  it("maps a cooldown to 429 with the retry-after in details", async () => {
    const { h, call } = setup();
    h.services.readout.mockRejectedValueOnce(new CooldownError(123));
    const r = await call("POST", `/api/experiments/${KEY}/readout`, { refresh: true });
    expect(r.status).toBe(429);
    expect(r.json.error.details.retryAfterSeconds).toBe(123);
  });

  it("does not leak unknown error messages", async () => {
    const { h, call } = setup();
    h.services.list.mockRejectedValueOnce(new Error("secret sk-ant-123 at /etc/passwd"));
    const r = await call("GET", "/api/experiments");
    expect(r.status).toBe(500);
    expect(r.text).not.toContain("sk-ant");
  });

  it("validates simulate input", async () => {
    const { h, call } = setup();
    expect((await call("POST", `/api/experiments/${KEY}/simulate`, { users: 0, effects: [] })).status).toBe(400);
    expect((await call("POST", `/api/experiments/${KEY}/simulate`, { users: 999_999, effects: [] })).status).toBe(400);
    expect(h.services.simulate).not.toHaveBeenCalled();
  });
});

describe("static SPA", () => {
  it("injects the token into index.html for a logged-in session, falls back for routes and blocks traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "expilot-web-"));
    try {
      await mkdir(join(root, "assets"));
      await writeFile(join(root, "index.html"), '<meta name="expilot-token" content="__EXPILOT_TOKEN__">');
      await writeFile(join(root, "assets", "a.js"), "1");
      const { app, login } = setup({ webRoot: root });
      const cookie = { cookie: await login() };
      const get = (p: string) => app.request(`http://localhost${p}`, { headers: cookie });
      const index = await (await get("/")).text();
      expect(index).toContain(TOKEN);
      expect(index).not.toContain("__EXPILOT_TOKEN__");
      expect(await (await get("/x/some-route")).text()).toContain(TOKEN);
      const js = await get("/assets/a.js");
      expect(js.headers.get("content-type")).toContain("javascript");
      expect((await get("/assets/missing.js")).status).toBe(404);
      const trav = await get("/..%2f..%2fetc%2fpasswd");
      expect([403, 404, 200]).toContain(trav.status);
      expect(await trav.text()).not.toContain("root:");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never hands the CSRF token to a client without the session cookie (review major: scripted gate driving)", async () => {
    const root = await mkdtemp(join(tmpdir(), "expilot-web-"));
    try {
      await writeFile(join(root, "index.html"), '<meta name="expilot-token" content="__EXPILOT_TOKEN__">');
      const { h, app } = setup({ webRoot: root });
      for (const p of ["/", "/x/anything", "/index.html"]) {
        const res = await app.request(`http://127.0.0.1:4317${p}`);
        expect(res.status).toBe(401);
        expect(await res.text()).not.toContain(TOKEN);
      }
      // so a script cannot even start: no token, no session, no gate
      const post = await app.request(`http://127.0.0.1:4317/api/experiments/${KEY}/launch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ typedConfirmation: KEY }) });
      expect(post.status).toBe(401);
      expect(h.issue).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("one-time login (review major)", () => {
  it("exchanges the code once for an HttpOnly SameSite=Strict cookie; a reused or wrong code is refused", async () => {
    const { app } = setup();
    const bad = await app.request("http://localhost:4317/login?code=nope");
    expect(bad.status).toBe(403);
    expect(bad.headers.get("set-cookie")).toBeNull();
    const ok = await app.request(`http://localhost:4317/login?code=${LOGIN}`);
    expect(ok.status).toBe(302);
    const setCookie = ok.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(new RegExp(`^${SESSION_COOKIE}=[0-9a-f]{48}`));
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const again = await app.request(`http://localhost:4317/login?code=${LOGIN}`);
    expect(again.status).toBe(403);
  });

  it("requires the session cookie AND the CSRF token on every /api route except health", async () => {
    const { h, app, login } = setup();
    const cookie = await login();
    const noCookie = await app.request("http://localhost:4317/api/experiments", { headers: { [TOKEN_HEADER]: TOKEN } });
    expect(noCookie.status).toBe(401);
    const forged = await app.request("http://localhost:4317/api/experiments", { headers: { [TOKEN_HEADER]: TOKEN, cookie: `${SESSION_COOKIE}=${"0".repeat(48)}` } });
    expect(forged.status).toBe(401);
    const noToken = await app.request("http://localhost:4317/api/experiments", { headers: { cookie } });
    expect(noToken.status).toBe(403);
    expect(h.services.list).not.toHaveBeenCalled();
    expect((await app.request("http://localhost:4317/api/experiments", { headers: { cookie, [TOKEN_HEADER]: TOKEN } })).status).toBe(200);
  });
});

describe("gates: cli-only mode", () => {
  it("launch, close and live simulate are refused (403) and mint nothing; reads still work", async () => {
    const { h, call } = setup({ gates: "cli-only" });
    expect((await call("POST", `/api/experiments/${KEY}/launch`, { typedConfirmation: KEY })).json.error.code).toBe("GATES_CLI_ONLY");
    expect((await call("POST", `/api/experiments/${KEY}/close`, { chosenKey: WINNER, typedConfirmation: WINNER })).json.error.code).toBe("GATES_CLI_ONLY");
    h.state.simulateRequired = true;
    const sim = await call("POST", `/api/experiments/${KEY}/simulate`, { users: 10, effects: [], typedConfirmation: KEY });
    expect(sim.json.error.code).toBe("GATES_CLI_ONLY");
    noMint(h);
    expect(h.services.launch).not.toHaveBeenCalled();
    expect(h.services.close).not.toHaveBeenCalled();
    expect(h.services.simulate).not.toHaveBeenCalled();
    expect((await call("GET", "/api/experiments")).status).toBe(200);
    expect((await call("GET", "/api/health")).json.gates).toBe("cli-only");
  });
});

describe("live simulate gate", () => {
  it("needs the experiment key typed when live Flagsmith would receive synthetic traffic, and mints a gate_simulate approval", async () => {
    const { h, call } = setup();
    h.state.simulateRequired = true;
    const none = await call("POST", `/api/experiments/${KEY}/simulate`, { users: 10, effects: [] });
    expect(none.status).toBe(400);
    expect(h.services.simulate).not.toHaveBeenCalled();
    const wrong = await call("POST", `/api/experiments/${KEY}/simulate`, { users: 10, effects: [], typedConfirmation: "nope" });
    expect(wrong.status).toBe(400);
    const ok = await call("POST", `/api/experiments/${KEY}/simulate`, { users: 10, effects: [], typedConfirmation: KEY });
    expect(ok.status).toBe(200);
    const approvals = (h.services.simulate.mock.calls[0]![0] as { approvals: Approval[] }).approvals;
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ action: "simulate.live", gate: "gate_simulate", channel: "console", approvedBy: "ada" });
  });

  it("against the mock no gate is needed and no approval is minted", async () => {
    const { h, call } = setup();
    expect((await call("POST", `/api/experiments/${KEY}/simulate`, { users: 10, effects: [] })).status).toBe(200);
    noMint(h);
  });
});
