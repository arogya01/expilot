import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PreregBodySchema, type PreregBody } from "@expilot/contracts";
import { spawnSync } from "node:child_process";
import { createCleanupGenerator, generateCleanup, gitLocation } from "../src/index.js";
import { CONTROL, FIXTURE, SCRATCH, cleanupScratch, TREATMENT, hashDir, scratchDir, syntaxErrors, updatedTexts } from "./helpers.js";

afterAll(cleanupScratch);

const SLOW = 180_000;

function prereg(): PreregBody {
  return PreregBodySchema.parse({
    schemaVersion: 1,
    experimentKey: "checkout_cta_copy",
    hypothesis: "A benefit-led call to action lifts completed checkouts",
    flagKey: "checkout_cta_copy",
    control: { key: "control", value: { type: "string", value: "Buy now" } },
    variations: [{ key: "complete_secure_checkout", value: { type: "string", value: "Complete secure checkout" }, weight: 50 }],
    primaryMetric: {
      metric: { name: "checkout_completed", aggregation: "occurrence", direction: "up", event: "checkout_completed" },
      expectedDirection: "increase",
    },
    guardrails: [
      { metric: { name: "refund_requested", aggregation: "occurrence", direction: "down", event: "refund_requested" }, expectedDirection: "not_increase", tolerance: 0.1 },
    ],
    baselineRate: 0.1,
    mde: 0.2,
    sampleSize: { method: "two-proportion-z", alpha: 0.05, power: 0.8, baselineRate: 0.1, mde: 0.2, perArm: 3000, total: 6000 },
    minIdentitiesPerArm: 3000,
    maxIdentitiesPerArm: 6000,
    minDurationHours: 0,
    stoppingRules: {},
    rolloutPercentage: 100,
  });
}

describe("fixture app: ship the treatment", () => {
  const a = generateCleanup(FIXTURE, "checkout_cta_copy", TREATMENT, ["control", "complete_secure_checkout"]);
  const out = updatedTexts(a);

  it("changes exactly the three files that use the experiment", () => {
    expect(a.diffs.map((d) => d.path)).toEqual(["src/components/CheckoutButton.tsx", "src/components/OrderSummary.tsx", "src/server/checkout.ts"]);
    expect(a.warnings).toEqual([]);
    expect(a.callSites.every((s) => s.action === "collapse")).toBe(true);
  });

  it("collapses the button to the benefit-led copy and drops the hook, the aliases and the unused import", () => {
    const t = out.get("src/components/CheckoutButton.tsx") ?? "";
    expect(t).not.toContain("useExperiment");
    expect(t).not.toContain("checkout_cta_copy");
    expect(t).not.toContain("isSecure");
    expect(t).not.toContain("Buy now");
    expect(t).toContain('<button className="cta cta--benefit" onClick={handlePay} disabled={busy}>');
    expect(t).toContain("Complete secure checkout");
    expect(t).toContain('<p className="cta-note">Free returns within 30 days</p>');
    expect(t).not.toContain("&&");
  });

  it("keeps the metric tracking calls (primary event) and leaves the guardrail component alone", () => {
    const t = out.get("src/components/CheckoutButton.tsx") ?? "";
    expect(t).toContain('flagsmith.trackEvent("checkout_completed", { value: total })');
    expect(out.get("src/server/checkout.ts")).toContain('client.trackEvent("checkout_completed"');
    expect(a.diffs.some((d) => d.path.includes("RefundRequest"))).toBe(false);
  });

  it("collapses the switch, the object map and the server-side early return", () => {
    const s = out.get("src/components/OrderSummary.tsx") ?? "";
    expect(s).not.toContain("HEADLINES");
    expect(s).not.toContain("switch");
    expect(s).toContain('return "Free returns within 30 days.";');
    expect(s).not.toContain("Taxes calculated");
    expect(s).toContain("<h2>Almost yours</h2>");
    const server = out.get("src/server/checkout.ts") ?? "";
    expect(server).toContain('return { userId, total: cartTotal, cta: "Complete secure checkout", freeReturns: true };');
    expect(server).not.toContain("freeReturns: false");
    expect(server).not.toContain("getExperimentFlag");
    expect(server).toContain('import { Flagsmith } from "@flagsmith/nodejs";');
  });

  it("never touches the unrelated experiment or the unrelated flags", () => {
    const s = out.get("src/components/OrderSummary.tsx") ?? "";
    expect(s).toContain('const layout = useExperiment("shipping_estimate_layout");');
    expect(s).toContain('layout?.variant === "compact" ? <span>Ships in 2-3 days</span> : <div>Estimated delivery: 2-3 days</div>');
    expect(s).toContain('import { useExperiment } from "@flagsmith/flagsmith/react";');
    expect(out.has("src/components/PaymentForm.tsx")).toBe(false);
    expect(a.diffs.some((d) => d.path.includes("PaymentForm"))).toBe(false);
    expect(out.get("src/server/checkout.ts")).toContain('flags.isFeatureEnabled("express_checkout")');
    expect(a.patch).not.toContain("express_checkout");
  });

  it("produces parseable code in every changed file", () => {
    for (const [p, text] of out) expect(syntaxErrors(text, p), p).toEqual([]);
  });

  it("is deterministic and does not modify the target repo", () => {
    const before = hashDir(FIXTURE);
    const again = generateCleanup(FIXTURE, "checkout_cta_copy", TREATMENT, ["control", "complete_secure_checkout"]);
    expect(again.patch).toBe(a.patch);
    expect(hashDir(FIXTURE)).toBe(before);
  });
});

describe("fixture app: keep control", () => {
  const a = generateCleanup(FIXTURE, "checkout_cta_copy", CONTROL, ["control", "complete_secure_checkout"]);
  const out = updatedTexts(a);

  it("collapses to the control behaviour and deletes the treatment-only note", () => {
    expect(a.warnings).toEqual([]);
    const t = out.get("src/components/CheckoutButton.tsx") ?? "";
    expect(t).toContain('<button className="cta" onClick={handlePay} disabled={busy}>');
    expect(t).toContain("Buy now");
    expect(t).not.toContain("cta-note");
    expect(t).not.toContain("benefit");
    expect(t).not.toContain("useExperiment");
    const s = out.get("src/components/OrderSummary.tsx") ?? "";
    expect(s).toContain('return "Taxes calculated at checkout.";');
    expect(s).toContain("<h2>Review your order</h2>");
    expect(s).not.toContain("Almost yours");
    const server = out.get("src/server/checkout.ts") ?? "";
    expect(server).toContain('return { userId, total: cartTotal, cta: "Buy now", freeReturns: false };');
    expect(server).not.toContain("flag.value");
  });

  it("leaves the unrelated experiment and flags untouched here too", () => {
    const s = out.get("src/components/OrderSummary.tsx") ?? "";
    expect(s).toContain('useExperiment("shipping_estimate_layout")');
    expect(out.has("src/components/PaymentForm.tsx")).toBe(false);
    for (const [p, text] of out) expect(syntaxErrors(text, p), p).toEqual([]);
  });

  it("reports per-file stats through the CleanupGenerator contract", async () => {
    const outDir = scratchDir("out-");
    const gen = createCleanupGenerator({ tmpDir: SCRATCH });
    const plan = await gen.plan({ prereg: prereg(), repoRoot: FIXTURE, chosenKey: "control" });
    expect(plan.filesToChange).toEqual(a.diffs.map((d) => d.path));
    expect(plan.chosenValue).toBe("Buy now");
    expect(plan.callSites.filter((s) => s.kind === "useExperiment" || s.kind === "getExperimentFlag")).toHaveLength(3);
    expect(fs.existsSync(path.join(outDir, "cleanup.patch"))).toBe(false);
  });
});

describe("CleanupGenerator.generate end to end (patch file, git apply --check, typecheck)", () => {
  for (const chosenKey of ["complete_secure_checkout", "control"]) {
    it(`validates the patch for "${chosenKey}"`, async () => {
      const before = hashDir(FIXTURE);
      const outDir = path.join(scratchDir("out-"), "experiments", "checkout_cta_copy");
      const result = await createCleanupGenerator({ tmpDir: SCRATCH }).generate({ prereg: prereg(), repoRoot: FIXTURE, chosenKey, outDir });

      expect(result.patchPath).toBe(path.join(outDir, "cleanup.patch"));
      expect(fs.readFileSync(result.patchPath, "utf8")).toBe(result.patch);
      expect(result.patch).toMatch(/^diff --git a\/src\/components\/CheckoutButton\.tsx b\/src\/components\/CheckoutButton\.tsx\n--- a\/src/);
      expect(result.validation.gitApplyCheck.ok).toBe(true);
      expect(result.validation.typecheck).toMatchObject({ ok: true, skipped: false });
      expect(result.warnings).toEqual([]);
      expect(result.files.map((f) => f.path)).toEqual(["src/components/CheckoutButton.tsx", "src/components/OrderSummary.tsx", "src/server/checkout.ts"]);
      expect(result.files.every((f) => f.callSitesCollapsed === 1 && f.linesRemoved > f.linesAdded)).toBe(true);
      expect(result.files.find((f) => f.path === "src/components/CheckoutButton.tsx")?.importsRemoved).toEqual(["useExperiment"]);
      expect(result.files.find((f) => f.path === "src/server/checkout.ts")?.importsRemoved).toEqual(["Flag"]);
      const loc = gitLocation(FIXTURE);
      expect(result.applyCommands.join("\n")).toContain(`git apply ${loc && loc.prefix !== "" ? `--directory=${loc.prefix} ` : ""}${result.patchPath}`);
      expect(result.applyCommands.some((c) => c.startsWith("gh pr create"))).toBe(true);
      expect(result.applyCommands[1]).toBe("git switch -c expilot/cleanup-checkout_cta_copy");
      // never `git add -A`: only the files the patch touches
      expect(result.applyCommands.some((c) => c === "git add -A")).toBe(false);
      expect(result.applyCommands.find((c) => c.startsWith("git add --"))).toContain("src/components/CheckoutButton.tsx");
      expect(hashDir(FIXTURE)).toBe(before);
    }, SLOW);
  }

  it("the printed commands really apply the patch when the target is a SUBDIRECTORY of a bigger git repo (review major)", async () => {
    const mono = scratchDir("mono-");
    const app = path.join(mono, "packages", "app");
    fs.cpSync(FIXTURE, app, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: mono, encoding: "utf8" });
    expect(git("init", "-q").status).toBe(0);
    expect(git("add", ".").status).toBe(0);
    expect(git("commit", "-q", "-m", "init").status).toBe(0);
    expect(gitLocation(app)).toEqual({ toplevel: fs.realpathSync(mono), prefix: "packages/app" });

    const outDir = path.join(scratchDir("out-"), "experiments", "checkout_cta_copy");
    const result = await createCleanupGenerator({ tmpDir: SCRATCH }).generate({ prereg: prereg(), repoRoot: app, chosenKey: "complete_secure_checkout", outDir });
    expect(result.validation.gitApplyCheck).toMatchObject({ ok: true });
    expect(result.validation.gitApplyCheck.output).toMatch(/real work tree/);

    // the naive commands (cd into the package, plain git apply) skip every hunk with exit 0: this is the bug
    const naive = spawnSync("sh", ["-c", `cd ${JSON.stringify(app)} && git apply -v ${JSON.stringify(result.patchPath)}`], { encoding: "utf8" });
    expect(`${naive.stdout}${naive.stderr}`).toMatch(/Skipped patch/);

    // the printed commands: top level + --directory, then stage only the touched files
    expect(result.applyCommands[0]).toBe(`cd ${fs.realpathSync(mono)}`);
    expect(result.applyCommands[2]).toContain("--directory=packages/app");
    const stageLine = result.applyCommands[3] ?? "";
    expect(stageLine).toMatch(/^git add -- packages\/app\/src\/components\/CheckoutButton\.tsx /);
    const run = spawnSync("sh", ["-c", [result.applyCommands[0], result.applyCommands[2], stageLine].join(" && ")], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const status = git("status", "--short").stdout;
    expect(status).toContain("M  packages/app/src/components/CheckoutButton.tsx");
    expect(status).toContain("M  packages/app/src/server/checkout.ts");
  }, SLOW);

  it("reports a patch that no longer applies as a failed check (not silently ok)", async () => {
    const lone = scratchDir("lone-");
    fs.cpSync(FIXTURE, lone, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
    const outDir = path.join(scratchDir("out-"), "experiments", "checkout_cta_copy");
    const gen = createCleanupGenerator({ tmpDir: SCRATCH });
    const first = await gen.generate({ prereg: prereg(), repoRoot: lone, chosenKey: "complete_secure_checkout", outDir });
    expect(first.validation.gitApplyCheck.ok).toBe(true);
    // a patch built for the original files no longer applies once the working tree moved on
    fs.writeFileSync(path.join(lone, "src", "components", "CheckoutButton.tsx"), "export const unrelated = 1;\n");
    const { validatePatch } = await import("../src/index.js");
    const again = validatePatch(lone, first.patch, { tmpDir: SCRATCH });
    expect(again.gitApplyCheck.ok).toBe(false);
  }, SLOW);

  it("rejects a choice that is not a variation of the experiment", async () => {
    await expect(createCleanupGenerator({ tmpDir: SCRATCH }).plan({ prereg: prereg(), repoRoot: FIXTURE, chosenKey: "nope" })).rejects.toThrow(/not a variation/);
  });
});
