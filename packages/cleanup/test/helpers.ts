import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { ts } from "ts-morph";
import { generateCleanup, type ChosenVariation, type CleanupAnalysis } from "../src/index.js";

export const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../demo/checkout-app");

export const TREATMENT: ChosenVariation = { key: "complete_secure_checkout", value: "Complete secure checkout" };
export const CONTROL: ChosenVariation = { key: "control", value: "Buy now" };

/** All scratch dirs live under the project's gitignored .scratch/, never in the OS temp dir. */
const SCRATCH_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.scratch/cleanup-tmp");
/** Unique per test file (module instance), so parallel files never delete each other's directories. */
export const SCRATCH = path.join(SCRATCH_ROOT, randomUUID());

export function cleanupScratch(): void {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}

export function scratchDir(prefix: string): string {
  fs.mkdirSync(SCRATCH, { recursive: true });
  return fs.realpathSync(fs.mkdtempSync(path.join(SCRATCH, prefix)));
}

export function tmpRepo(files: Record<string, string>): string {
  const dir = scratchDir("repo-");
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, "utf8");
  }
  return dir;
}

export function updatedTexts(a: CleanupAnalysis): Map<string, string> {
  return new Map(a.outcomes.map((o) => [o.relPath, o.updated]));
}

/** Runs the cleanup on an in-memory repo and returns the analysis plus a path -> final text lookup. */
export function runOn(files: Record<string, string>, chosen: ChosenVariation, flagKey = "k"): { a: CleanupAnalysis; out: (p: string) => string } {
  const dir = tmpRepo(files);
  const a = generateCleanup(dir, flagKey, chosen, ["control", "treat"]);
  const texts = updatedTexts(a);
  return { a, out: (p) => texts.get(p) ?? files[p] ?? "" };
}

/** Syntax errors in `text` (a rewrite must never produce unparsable code). */
export function syntaxErrors(text: string, fileName: string): string[] {
  const r = ts.transpileModule(text, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022 },
  });
  return (r.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

export function hashDir(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (name === "node_modules") continue;
      if (fs.statSync(p).isDirectory()) walk(p);
      else h.update(p).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}
