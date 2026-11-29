import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DiagnosticCategory, Project, ts } from "ts-morph";
import type { PatchValidation } from "@expilot/contracts";
import { toPosix } from "./project.js";

const COPY_SKIP = new Set(["node_modules", ".git", "dist", "build", ".scratch"]);

function nearestNodeModules(from: string): string | undefined {
  let dir = from;
  for (;;) {
    const candidate = path.join(dir, "node_modules");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function runGit(cwd: string, args: string[], input: string): { ok: boolean; output: string } {
  // The temp copy must behave as a plain directory even when the temp base sits inside some other git work tree.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const r = spawnSync("git", args, { cwd, input, encoding: "utf8", env });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.error) return { ok: false, output: `failed to run git: ${r.error.message}` };
  return { ok: r.status === 0, output };
}

export interface GitLocation {
  /** Absolute path of the git work tree that contains the repo (it can be larger than the target repo). */
  toplevel: string;
  /** Path of the target repo inside that work tree, no trailing slash ("" when the target IS the top level). */
  prefix: string;
}

/**
 * Where the target repo sits inside a git work tree, or null when it is not in one. Patch paths are relative to the TARGET
 * repo, but `git apply` resolves them against the work-tree top level, so a target that lives in a subdirectory (a monorepo
 * package, or the bundled demo app inside ExPilot's own repo) silently applies NOTHING ("Skipped patch ...", exit 0)
 * unless the command is run from the top level with --directory=<prefix>.
 */
export function gitLocation(repoRoot: string): GitLocation | null {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const top = spawnSync("git", ["-C", repoRoot, "rev-parse", "--show-toplevel"], { encoding: "utf8", env });
  if (top.error || top.status !== 0) return null;
  const prefix = spawnSync("git", ["-C", repoRoot, "rev-parse", "--show-prefix"], { encoding: "utf8", env });
  if (prefix.error || prefix.status !== 0) return null;
  return { toplevel: fs.realpathSync(top.stdout.trim()), prefix: prefix.stdout.trim().replace(/\/+$/, "") };
}

/**
 * `git apply --check` against the REAL work tree, the way the printed commands will run it (top level + --directory), without
 * modifying anything. "Skipped patch" in the verbose output means git ignored a hunk: that is a failure, not an ok.
 */
export function checkAgainstWorkTree(repoRoot: string, patch: string): { ok: boolean; output: string } {
  const loc = gitLocation(repoRoot);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const cwd = loc ? loc.toplevel : repoRoot;
  const args = ["apply", "--check", "-v", ...(loc && loc.prefix !== "" ? [`--directory=${loc.prefix}`] : []), "-"];
  const r = spawnSync("git", args, { cwd, input: patch, encoding: "utf8", env });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.error) return { ok: false, output: `failed to run git: ${r.error.message}` };
  if (/Skipped patch/.test(output)) return { ok: false, output: `git would silently SKIP hunks:\n${output}` };
  return { ok: r.status === 0, output };
}

/** In-process equivalent of `tsc --noEmit -p <dir>`: error diagnostics as stable, line-independent strings. */
export function typecheckDir(dir: string): string[] {
  const project = new Project({ tsConfigFilePath: path.join(dir, "tsconfig.json") });
  return project
    .getPreEmitDiagnostics()
    .filter((d) => d.getCategory() === DiagnosticCategory.Error)
    .map((d) => {
      const sf = d.getSourceFile();
      const file = sf ? toPosix(path.relative(dir, sf.getFilePath())) : "(global)";
      const line = d.getLineNumber();
      const msg = ts.flattenDiagnosticMessageText(d.compilerObject.messageText, "\n").replace(/\s+/g, " ");
      return `${file}${line ? `(${line})` : ""}: TS${d.getCode()}: ${msg}`;
    });
}

const withoutLine = (e: string): string => e.replace(/^([^(:]+)\(\d+\)/, "$1");

/**
 * Validates `patch` against a throwaway copy of `repoRoot`: `git apply --check`, a real apply, and (when the repo has a
 * tsconfig) a typecheck of the patched copy. Only errors that the patch INTRODUCES count; pre-existing errors are reported
 * but do not fail validation. The target repo is never modified.
 */
export interface ValidateOptions {
  /** Where the throwaway copy is made. Defaults to $EXPILOT_TMPDIR, then the OS temp dir. */
  readonly tmpDir?: string;
}

export function validatePatch(repoRoot: string, patch: string, opts: ValidateOptions = {}): PatchValidation {
  if (patch.trim() === "") {
    return { gitApplyCheck: { ok: true, output: "empty patch: nothing to apply" }, typecheck: { ok: true, skipped: true, output: "empty patch" } };
  }
  const base = opts.tmpDir ?? process.env.EXPILOT_TMPDIR ?? os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(base, "expilot-cleanup-")));
  const linked = path.join(tmp, "node_modules");
  try {
    fs.cpSync(repoRoot, tmp, {
      recursive: true,
      filter: (src) => !COPY_SKIP.has(path.basename(src)) || src === repoRoot,
    });
    const nm = nearestNodeModules(repoRoot);
    if (nm && !fs.existsSync(linked)) fs.symlinkSync(nm, linked, "dir");

    const hasTsconfig = fs.existsSync(path.join(tmp, "tsconfig.json"));
    const baseline = hasTsconfig ? typecheckDir(tmp) : [];

    const check = runGit(tmp, ["apply", "--check", "-"], patch);
    const real = check.ok ? checkAgainstWorkTree(repoRoot, patch) : { ok: true, output: "" };
    const gitApplyCheck = {
      ok: check.ok && real.ok,
      output: !check.ok ? check.output : real.ok ? "git apply --check: ok (also against the real work tree)" : `does not apply to the work tree at ${repoRoot}: ${real.output}`,
    };
    if (!check.ok || !real.ok) {
      return { gitApplyCheck, typecheck: { ok: false, skipped: true, output: "skipped: the patch does not apply cleanly" } };
    }
    const applied = runGit(tmp, ["apply", "-"], patch);
    if (!applied.ok) {
      return { gitApplyCheck: { ok: false, output: `git apply failed after a passing --check: ${applied.output}` }, typecheck: { ok: false, skipped: true, output: "skipped: patch could not be applied" } };
    }
    if (!hasTsconfig) {
      return { gitApplyCheck, typecheck: { ok: true, skipped: true, output: "skipped: target repo has no tsconfig.json" } };
    }

    const patched = typecheckDir(tmp);
    const remaining = new Map<string, number>();
    for (const e of baseline) remaining.set(withoutLine(e), (remaining.get(withoutLine(e)) ?? 0) + 1);
    const introduced: string[] = [];
    for (const e of patched) {
      const key = withoutLine(e);
      const n = remaining.get(key) ?? 0;
      if (n > 0) remaining.set(key, n - 1);
      else introduced.push(e);
    }
    const note = baseline.length > 0 ? ` (${baseline.length} pre-existing error(s) in the repo before the patch)` : "";
    return introduced.length === 0
      ? { gitApplyCheck, typecheck: { ok: true, skipped: false, output: `typecheck of patched copy: no new errors${note}` } }
      : { gitApplyCheck, typecheck: { ok: false, skipped: false, output: introduced.join("\n") } };
  } finally {
    try {
      if (fs.existsSync(linked) && fs.lstatSync(linked).isSymbolicLink()) fs.unlinkSync(linked);
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort cleanup of a temp dir */
    }
  }
}
