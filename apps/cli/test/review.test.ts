import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEMO_HYPOTHESIS, startMockFlagsmith } from "@expilot/agent";
import type { PreregBody } from "@expilot/contracts";
import { defaultDemoRepo } from "../src/demo.js";
import { runCli } from "../src/main.js";
import { capture, testCtx, tmpDir } from "./helpers.js";

const repo = defaultDemoRepo();
const LONG = 120_000;

async function planned(dir: string, extra: string[] = []): Promise<string> {
  const cap = capture();
  expect(await runCli(["plan", DEMO_HYPOTHESIS, "--repo", repo, "--experiments-dir", dir, "--json", ...extra], testCtx(cap))).toBe(0);
  return (JSON.parse(cap.out.join("\n")) as { prereg: { body: { experimentKey: string } } }).prereg.body.experimentKey;
}

describe("cli usage errors honour the --json contract and exit codes (review minor)", () => {
  it("an unknown command or a missing argument with --json prints one {error:{code,message}} document on stdout and exits 2", async () => {
    for (const argv of [["--json", "bogus"], ["--json", "plan"], ["--json", "close"]]) {
      const cap = capture();
      expect(await runCli(argv, testCtx(cap)), argv.join(" ")).toBe(2);
      expect(cap.out).toHaveLength(1);
      expect(JSON.parse(cap.out[0] ?? "")).toMatchObject({ error: { code: "USAGE", message: expect.any(String) } });
    }
  });

  it("an invalid --effect spec is a usage error (2), like an invalid --users", async () => {
    const dir = await tmpDir();
    const key = await planned(dir);
    const cap = capture();
    expect(await runCli(["simulate", key, "--users", "5", "--effect", "garbage", "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(2);
    expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ error: { code: "USAGE", message: expect.stringContaining("--effect") } });
    const cap2 = capture();
    expect(await runCli(["simulate", key, "--users", "abc", "--effect", "x:+1%", "--experiments-dir", dir, "--json"], testCtx(cap2))).toBe(2);
  });
});

describe("audit and watch fail fast (review minor)", () => {
  it("audit verify / show of an unknown experiment exit 1 instead of printing an empty OK", async () => {
    const dir = await tmpDir();
    for (const argv of [["audit", "verify", "nope"], ["audit", "show", "nope"]]) {
      const cap = capture();
      expect(await runCli([...argv, "--experiments-dir", dir, "--json"], testCtx(cap)), argv.join(" ")).toBe(1);
      expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ error: { message: expect.stringContaining("does not exist") } });
    }
  });

  it("watch on an experiment that is not launched exits 1 at once (no 60 s / 120 s retries)", async () => {
    const dir = await tmpDir();
    const key = await planned(dir);
    const cap = capture();
    const started = Date.now();
    expect(await runCli(["watch", key, "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(cap.out.join("\n"))).toMatchObject({ error: { message: expect.stringContaining("not launched") } });
  });

  it("audit verify catches a truncated log (exit 1)", async () => {
    const dir = await tmpDir();
    const key = await planned(dir);
    const path = join(dir, key, "audit.jsonl");
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, `${lines.slice(0, -1).join("\n")}\n`);
    const cap = capture();
    expect(await runCli(["audit", "verify", key, "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(1);
  });
});

describe("launch wording, plan --demo-small, amend gate", () => {
  it(
    "launch says 'started experiment', never 'created start experiment'",
    async () => {
      const dir = await tmpDir();
      const key = await planned(dir);
      const cap = capture();
      expect(await runCli(["launch", key, "--yes", "--experiments-dir", dir], testCtx(cap))).toBe(0);
      expect(cap.text()).toMatch(/started\s+experiment \(id \d+\)/);
      expect(cap.text()).not.toMatch(/created start experiment/);
    },
    LONG,
  );

  it("plan --demo-small produces demo assumptions with 121 identities per arm and no minimum duration", async () => {
    const dir = await tmpDir();
    const cap = capture();
    expect(await runCli(["plan", "Shorter signup form increases signups", "--demo-small", "--experiments-dir", dir, "--json"], testCtx(cap))).toBe(0);
    const doc = JSON.parse(cap.out.join("\n")) as { prereg: { body: PreregBody } };
    expect(doc.prereg.body).toMatchObject({ baselineRate: 0.15, mde: 1, minDurationHours: 0, minIdentitiesPerArm: 121 });
  });

  it(
    "amend after launch is human-gated: refused without a gate answer, accepted with one and labelled as gated",
    async () => {
      const dir = await tmpDir();
      const key = await planned(dir);
      expect(await runCli(["launch", key, "--yes", "--experiments-dir", dir], testCtx(capture()))).toBe(0);
      const body = (JSON.parse(await readFile(join(dir, key, "prereg.json"), "utf8")) as { body: PreregBody }).body;
      const { writeFile } = await import("node:fs/promises");
      const file = join(dir, "relaxed.json");
      await writeFile(file, JSON.stringify({ ...body, winThreshold: 0.6 }));
      const argv = ["amend", key, "--file", file, "--reason", "impatient", "--experiments-dir", dir];

      // the default test prompter refuses to answer any gate
      const refused = capture();
      expect(await runCli(argv, testCtx(refused))).not.toBe(0);
      expect(((JSON.parse(await readFile(join(dir, key, "prereg.json"), "utf8")) as { amendments: unknown[] }).amendments)).toHaveLength(0);

      const ok = capture();
      expect(await runCli([...argv, "--yes"], testCtx(ok))).toBe(0);
      expect(ok.text()).toMatch(/GATE: you are changing the pre-registered rules/);
      expect(ok.text()).toMatch(/winThreshold: 0.95 -> 0.6/);
      expect(ok.text()).toMatch(/\(human-gated\)/);
      const events = (await readFile(join(dir, key, "audit.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
      expect(events.filter((e) => e.type === "prereg.amended").at(-1)?.data).toMatchObject({ gated: true, afterLaunch: true });
    },
    LONG,
  );
});

describe("mock serve", () => {
  it("a busy port is a clear usage error with a hint, not a raw EADDRINUSE", async () => {
    const busy = await startMockFlagsmith({ port: 0 });
    try {
      const port = new URL(busy.url).port;
      const cap = capture();
      expect(await runCli(["mock", "serve", "--port", port], testCtx(cap))).toBe(2);
      expect(cap.text()).toMatch(/already in use; pick another with --port/);
    } finally {
      await busy.close();
    }
  });
});
