import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareVersions, lowestVersionOfRange, meetsMinimum, parseVersion } from "../src/repo/semver.js";
import { grepRepo } from "../src/repo/grep.js";
import { isSecretBearingName } from "../src/repo/files.js";
import { scanRepo } from "../src/repo/scan.js";
import { stripComments } from "../src/repo/strip.js";
import { tempDir, writeTree } from "./helpers.js";

const CHECKOUT = `
import flagsmith from "@flagsmith/flagsmith";
import { useExperiment } from "@flagsmith/flagsmith/react";

const CHECKOUT_DONE = "checkout_completed";

export function CheckoutButton() {
  const { variant } = useExperiment("checkout_cta_copy");
  // flagsmith.trackEvent("commented_out_event");
  /* flagsmith.trackEvent("block_commented_event") */
  const onClick = () => {
    flagsmith.trackEvent(CHECKOUT_DONE);
    flagsmith.trackEvent("refund_requested");
    flagsmith.trackEvent(\`dynamic_\${x}\`);
    flagsmith.trackEvent("$flag_exposure");
  };
  const url = "http://example.com//not-a-comment"; flagsmith.trackEvent("after_url_string");
  return variant === "complete_secure_checkout" ? <button onClick={onClick}>Complete secure checkout</button> : <button onClick={onClick}>Buy now</button>;
}
`;

const SERVER = `
import { Flagsmith } from "@flagsmith/nodejs";
const fs = new Flagsmith({
  environmentKey: process.env.FLAGSMITH_SERVER_KEY,
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/v1/" },
});
const good = new Flagsmith({ eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/" } });
const env = new Flagsmith({ eventProcessorConfig: { eventsApiUrl: process.env.FLAGSMITH_EVENTS_URL ?? "http://x/api/" } });
export async function pick(id: string) {
  const flag = await fs.getExperimentFlag("pricing_page", id);
  switch (flag.variant) {
    case "annual_first":
      return 1;
    default:
      return 0;
  }
}
`;

describe("scanRepo", () => {
  it("finds tracked events (literal + same-file constant), ignoring comments, dynamic names and $ names", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/Checkout.tsx": CHECKOUT, "src/server.ts": SERVER });
    const scan = await scanRepo(root);
    expect(scan.trackedEvents.map((e) => e.event).sort()).toEqual(["after_url_string", "checkout_completed", "refund_requested"]);
    const done = scan.trackedEvents.find((e) => e.event === "checkout_completed");
    expect(done).toMatchObject({ file: "src/Checkout.tsx" });
    expect(CHECKOUT.split("\n")[done!.line - 1]).toContain("trackEvent(CHECKOUT_DONE)");
    expect(scan.scannedFiles).toBe(2);
  });

  it("finds flag usages with the variation literals compared near the call", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/Checkout.tsx": CHECKOUT, "src/server.ts": SERVER });
    const scan = await scanRepo(root);
    const cta = scan.flagUsages.find((u) => u.flagKey === "checkout_cta_copy");
    expect(cta).toMatchObject({ call: "useExperiment", file: "src/Checkout.tsx", variationLiterals: ["complete_secure_checkout"] });
    const pricing = scan.flagUsages.find((u) => u.flagKey === "pricing_page");
    expect(pricing).toMatchObject({ call: "getExperimentFlag", variationLiterals: ["annual_first"] });
  });

  it("reports events URL options: v1 mistake, correct value, env var", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/server.ts": SERVER });
    const scan = await scanRepo(root);
    const byValue = (v: string) => scan.eventsUrls.find((u) => u.value === v);
    expect(byValue("http://localhost:8000/api/v1/")).toMatchObject({ ok: false, envVar: null });
    expect(byValue("http://localhost:8000/api/")).toMatchObject({ ok: true });
    const env = scan.eventsUrls.find((u) => u.envVar === "FLAGSMITH_EVENTS_URL");
    expect(env).toMatchObject({ value: null, ok: null });
  });

  it("reads SDK versions: resolved from node_modules or lockfile, else the lowest version the range allows", async () => {
    const root = await tempDir();
    await writeTree(root, {
      "package.json": JSON.stringify({ dependencies: { "@flagsmith/flagsmith": "^12.6.0", "@flagsmith/nodejs": "^9.0.0" }, devDependencies: { flagsmith: "^10.0.0" } }),
      "package-lock.json": JSON.stringify({ packages: { "node_modules/@flagsmith/nodejs": { version: "9.0.3" } } }),
      "node_modules/@flagsmith/flagsmith/package.json": JSON.stringify({ version: "12.3.0" }),
    });
    const scan = await scanRepo(root);
    const get = (n: string) => scan.sdks.find((s) => s.name === n);
    // installed 12.3.0 wins over the declared ^12.6.0 range and is below the 12.4.0 floor
    expect(get("@flagsmith/flagsmith")).toMatchObject({ declared: "^12.6.0", resolved: "12.3.0", meetsMinimum: false });
    // lockfile 9.0.3 < 9.1.0
    expect(get("@flagsmith/nodejs")).toMatchObject({ resolved: "9.0.3", meetsMinimum: false });
    // the npm package `flagsmith` is the legacy client without experiments, never "meets minimum"
    expect(get("flagsmith")).toMatchObject({ resolved: null, meetsMinimum: false });
  });

  it("uses the declared range's lowest version when nothing is installed", async () => {
    const root = await tempDir();
    await writeTree(root, { "package.json": JSON.stringify({ dependencies: { "@flagsmith/flagsmith": "^12.6.0", "@flagsmith/nodejs": "*" } }) });
    const scan = await scanRepo(root);
    expect(scan.sdks.find((s) => s.name === "@flagsmith/flagsmith")).toMatchObject({ resolved: null, meetsMinimum: true });
    expect(scan.sdks.find((s) => s.name === "@flagsmith/nodejs")).toMatchObject({ meetsMinimum: false });
  });

  it("handles Python manifests and sources", async () => {
    const root = await tempDir();
    await writeTree(root, {
      "requirements.txt": "flask==3.0\nflagsmith-django>=1.0\nflagsmith>=6.3.0,<7\n",
      "app.py": `import os
from flagsmith import Flagsmith
# fs.track_event("commented")
fs = Flagsmith(enable_events=True, events_api_url=os.environ["FLAGSMITH_EVENTS_URL"])
def go(identifier):
    flag = fs.get_experiment_flag("pricing_page", identifier=identifier)
    if flag.variant == "annual_first":
        fs.track_event("checkout_completed", identifier=identifier)
`,
    });
    const scan = await scanRepo(root);
    expect(scan.sdks).toEqual([{ name: "flagsmith", declared: ">=6.3.0,<7", resolved: null, file: "requirements.txt", meetsMinimum: true }]);
    expect(scan.trackedEvents.map((e) => e.event)).toEqual(["checkout_completed"]);
    expect(scan.eventsUrls[0]).toMatchObject({ envVar: "FLAGSMITH_EVENTS_URL", value: null });
    expect(scan.flagUsages[0]).toMatchObject({ flagKey: "pricing_page", call: "get_experiment_flag", variationLiterals: ["annual_first"] });

    const old = await tempDir();
    await writeTree(old, { "requirements.txt": "flagsmith==6.2.0\n" });
    expect((await scanRepo(old)).sdks[0]).toMatchObject({ resolved: "6.2.0", meetsMinimum: false });
  });

  it("skips node_modules, symlinks, .env files and unreadable dirs, and is deterministic", async () => {
    const root = await tempDir();
    await writeTree(root, {
      "node_modules/lib/index.js": 'flagsmith.trackEvent("in_node_modules")',
      ".env": 'FLAGSMITH_SERVER_KEY="trackEvent(\\"leak\\")"',
      "src/a.ts": 'flagsmith.trackEvent("a_event")',
      "src/b.ts": 'flagsmith.trackEvent("b_event")',
    });
    const outside = await tempDir();
    await writeTree(outside, { "x.ts": 'flagsmith.trackEvent("via_symlink")' });
    await symlink(outside, join(root, "linked"));
    const one = await scanRepo(root);
    const two = await scanRepo(root);
    expect(one).toEqual(two);
    expect(one.trackedEvents.map((e) => e.event)).toEqual(["a_event", "b_event"]);
  });

  it("rejects a missing root", async () => {
    await expect(scanRepo("/definitely/not/here/expilot")).rejects.toThrow(/does not exist/);
  });
});

describe("secret-bearing files never reach grep or the scan (review major)", () => {
  it("skips .env.json, .env.local.yaml, secrets.yaml, creds.json, keys and secret directories whatever the extension", async () => {
    const root = await tempDir();
    await writeTree(root, {
      ".env": "SECRET=abc-env",
      ".env.json": '{"SECRET":"abc-envjson"}',
      ".env.local.yaml": "password: abc-envyaml",
      "creds.yaml": "password: abc-yaml",
      "secrets.yaml": "abc-secrets",
      "config/credentials.json": '{"k":"abc-credjson"}',
      "keys/server.pem": "abc-pem",
      "secrets/inner.ts": "export const abc = 'abc-inner'",
      "docs/notes.md": "abc-in-markdown",
      "src/app.ts": "const abc = 1;",
    });
    const r = await grepRepo(root, "abc");
    expect(r.matches.map((m) => m.file)).toEqual(["src/app.ts"]);
    for (const name of [".env.json", "creds.yaml", "secrets.yaml", "credentials.json", "id_rsa", "server.pem", ".npmrc", "api-keys.json"]) {
      expect(isSecretBearingName(name), name).toBe(true);
    }
    for (const name of ["app.ts", "package.json", "tokenizer.ts", "keyboard.ts", "README.md"]) expect(isSecretBearingName(name), name).toBe(false);
  });

  it("scrubs secret-looking text out of matching lines before they go to the LLM", async () => {
    const root = await tempDir();
    await writeTree(root, {
      "src/a.ts": 'const apiKey = "sk-ant-api03-REALSECRETVALUE"; // trackEvent marker\nconst token = "ghp_abcdefghijklmnopqrstuv"; // marker\nconst x = "AKIAABCDEFGHIJKLMNOP"; // marker',
    });
    const r = await grepRepo(root, "marker");
    const text = r.matches.map((m) => m.text).join("\n");
    expect(text).not.toMatch(/REALSECRET|ghp_|AKIA/);
    expect(text).toContain("[REDACTED]");
  });
});

describe("grepRepo", () => {
  it("does literal case-insensitive search with file:line, never a regex", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/a.ts": "const a = 1;\ntrackEvent('Checkout_Done')\n", "src/b.ts": "x.y(z)\n(.*)" });
    const r = await grepRepo(root, "checkout_done");
    expect(r.matches).toEqual([{ file: "src/a.ts", line: 2, text: "trackEvent('Checkout_Done')" }]);
    expect((await grepRepo(root, "(.*)")).matches).toHaveLength(1);
    await expect(grepRepo(root, "")).rejects.toThrow();
    await expect(grepRepo(root, "x".repeat(201))).rejects.toThrow();
  });

  it("truncates at the match limit", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/a.ts": "needle\n".repeat(100) });
    const r = await grepRepo(root, "needle", 5);
    expect(r.matches).toHaveLength(5);
    expect(r.truncated).toBe(true);
  });
});

describe("semver", () => {
  it("parses and compares including prereleases", () => {
    const v = (s: string) => parseVersion(s)!;
    expect(compareVersions(v("9.1.0"), v("9.1.0-beta.1"))).toBe(1);
    expect(compareVersions(v("12.10.0"), v("12.4.0"))).toBe(1);
    expect(meetsMinimum(v("9.5.0"), "9.1.0")).toBe(true);
    expect(meetsMinimum(v("9.0.3"), "9.1.0")).toBe(false);
  });

  it("finds the lowest allowed version of npm and Python ranges", () => {
    const low = (r: string) => {
      const v = lowestVersionOfRange(r);
      return v ? `${v.major}.${v.minor}.${v.patch}` : null;
    };
    expect(low("^12.4.0")).toBe("12.4.0");
    expect(low("~9.1")).toBe("9.1.0");
    expect(low(">=9.1.0 <10")).toBe("9.1.0");
    expect(low("^8.0.0 || ^9.2.0")).toBe("8.0.0");
    expect(low("~=6.3")).toBe("6.3.0");
    expect(low("==6.3.0")).toBe("6.3.0");
    expect(low("12.x")).toBe("12.0.0");
    for (const none of ["*", "latest", "<2.0.0", "workspace:*", "", "github:org/repo", "^8.0.0 || *"]) expect(low(none)).toBeNull();
  });
});

describe("stripComments", () => {
  it("keeps line structure and string contents", () => {
    const src = 'a("//x") // gone\n/* multi\nline */ b("y")\n';
    const out = stripComments(src, "js");
    expect(out.split("\n").length).toBe(src.split("\n").length);
    expect(out).toContain('a("//x")');
    expect(out).not.toContain("gone");
    expect(out).toContain('b("y")');
    expect(stripComments('x = "# not a comment" # real', "py")).toBe('x = "# not a comment"       ');
  });
});
