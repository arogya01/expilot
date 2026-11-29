import fs from "node:fs";
import path from "node:path";
import { ts } from "ts-morph";
import {
  CONTROL_VARIANT_KEY,
  CleanupResultSchema,
  ExpilotError,
  type CleanupCallSite,
  type CleanupGenerator,
  type CleanupPlan,
  type CleanupResult,
  type PreregBody,
} from "@expilot/contracts";
import { FileCleaner, type FileOutcome, type FoldTarget } from "./file-cleaner.js";
import { loadProject, repoSourceFiles, toPosix } from "./project.js";
import { diffFile, joinPatch, type FileDiff } from "./patch.js";
import { gitLocation, validatePatch, type GitLocation, type ValidateOptions } from "./validate.js";

export type ChosenVariation = { key: string; value: string | number | boolean };

export interface CleanupAnalysis {
  readonly repoRoot: string;
  readonly callSites: CleanupCallSite[];
  readonly outcomes: FileOutcome[];
  readonly diffs: FileDiff[];
  readonly patch: string;
  readonly warnings: string[];
}

const EXPERIMENT_CALL = /\b(useExperiment|getExperimentFlag)\b/;

/** Variation keys other than the chosen one (and the reserved control key): leftovers of these mean dead experiment code. */
function staleLiterals(flagKey: string, chosenKey: string, allKeys: readonly string[]): string[] {
  return [flagKey, ...allKeys.filter((k) => k !== chosenKey && k !== CONTROL_VARIANT_KEY)];
}

function stringLiterals(text: string, fileName: string): { value: string; line: number }[] {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.jsx$/.test(fileName) ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found: { value: string; line: number }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      found.push({ value: n.text, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/**
 * Read-only analysis of `repoPath`: finds every call site of the experiment on `flagKey`, collapses it to `chosen`
 * and returns the new file contents, a unified diff and the sites it could not safely rewrite. Nothing is written.
 *
 * `siblingKeys` are the other variation keys of the experiment; they are only used to warn about leftovers.
 */
export function generateCleanup(
  repoPath: string,
  flagKey: string,
  chosen: ChosenVariation,
  siblingKeys: readonly string[] = [],
): CleanupAnalysis {
  const repoRoot = toPosix(fs.realpathSync(repoPath));
  const project = loadProject(repoRoot);
  const target: FoldTarget = { flagKey, chosenKey: chosen.key, chosenValue: chosen.value };
  const files = repoSourceFiles(project, repoRoot);

  const outcomes: FileOutcome[] = [];
  const unchangedFiles: { relPath: string; text: string }[] = [];
  for (const sf of files) {
    const text = sf.getFullText();
    const rel = toPosix(path.relative(repoRoot, sf.getFilePath()));
    if (!EXPERIMENT_CALL.test(text)) {
      unchangedFiles.push({ relPath: rel, text });
      continue;
    }
    const outcome = new FileCleaner(sf, rel, target, project).run();
    outcomes.push(outcome);
    if (outcome.updated === outcome.original) unchangedFiles.push({ relPath: rel, text: outcome.original });
  }

  const callSites = outcomes.flatMap((o) => o.sites);
  const diffs = outcomes
    .map((o) => diffFile(o.relPath, o.original, o.updated))
    .filter((d): d is FileDiff => d !== null);

  const warnings: string[] = [];
  const manualLines = new Set<string>();
  for (const s of callSites) {
    if (s.action !== "manual") continue;
    manualLines.add(`${s.file}:${s.line}`);
    warnings.push(`${s.file}:${s.line}: not rewritten (${s.kind}): ${s.note ?? "could not be rewritten safely"}`);
  }

  const stale = new Set(staleLiterals(flagKey, chosen.key, siblingKeys));
  const finalTexts = [...outcomes.map((o) => ({ relPath: o.relPath, text: o.updated })), ...unchangedFiles.filter((u) => !outcomes.some((o) => o.relPath === u.relPath))];
  for (const f of finalTexts.sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (![...stale].some((s) => f.text.includes(s))) continue;
    for (const lit of stringLiterals(f.text, f.relPath)) {
      if (!stale.has(lit.value) || manualLines.has(`${f.relPath}:${lit.line}`)) continue;
      warnings.push(`${f.relPath}:${lit.line}: still mentions "${lit.value}" after cleanup; review it by hand (shared types, props, tests or other files can depend on it)`);
    }
  }

  return { repoRoot, callSites, outcomes, diffs, patch: joinPatch(diffs), warnings };
}

function chosenFromPrereg(prereg: PreregBody, chosenKey: string): ChosenVariation {
  if (chosenKey === CONTROL_VARIANT_KEY) return { key: CONTROL_VARIANT_KEY, value: prereg.control.value.value };
  const v = prereg.variations.find((x) => x.key === chosenKey);
  if (!v) {
    const known = [CONTROL_VARIANT_KEY, ...prereg.variations.map((x) => x.key)].join(", ");
    throw new ExpilotError(`Cannot clean up: "${chosenKey}" is not a variation of experiment ${prereg.experimentKey} (known: ${known})`);
  }
  return { key: v.key, value: v.value.value };
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Commands the human runs. They stage ONLY the files the patch touches (never `git add -A`, which would sweep unrelated
 * work and unignored secrets into the commit), and they work when the target repo is a subdirectory of a bigger git repo:
 * run from the work-tree top level with --directory=<prefix>.
 */
export function applyCommands(prereg: PreregBody, repoRoot: string, patchPath: string, chosenKey: string, files: readonly string[], loc: GitLocation | null = gitLocation(repoRoot)): string[] {
  const branch = `expilot/cleanup-${prereg.experimentKey}`;
  const title = `chore: remove ${prereg.flagKey} experiment (roll out ${chosenKey})`;
  const prefix = loc?.prefix ?? "";
  const staged = files.map((f) => shellQuote(prefix === "" ? f : `${prefix}/${f}`)).join(" ");
  if (loc === null) {
    return [`cd ${shellQuote(repoRoot)}`, `git apply ${shellQuote(patchPath)}   # ${repoRoot} is not inside a git work tree, so there is no branch or PR to make`];
  }
  return [
    `cd ${shellQuote(loc.toplevel)}`,
    `git switch -c ${shellQuote(branch)}`,
    `git apply ${prefix === "" ? "" : `--directory=${shellQuote(prefix)} `}${shellQuote(patchPath)}`,
    `git add -- ${staged}`,
    `git commit -m ${shellQuote(title)}`,
    `gh pr create --title ${shellQuote(title)} --body ${shellQuote(`Collapses the ${prereg.flagKey} experiment call sites to "${chosenKey}" and removes dead branches. Generated by ExPilot; review before merging.`)}`,
  ];
}

function buildPlan(prereg: PreregBody, analysis: CleanupAnalysis, chosen: ChosenVariation): CleanupPlan {
  return {
    experimentKey: prereg.experimentKey,
    flagKey: prereg.flagKey,
    repoRoot: analysis.repoRoot,
    chosenKey: chosen.key,
    chosenValue: chosen.value,
    callSites: analysis.callSites,
    filesToChange: analysis.diffs.map((d) => d.path),
  };
}

export function createCleanupGenerator(opts: ValidateOptions = {}): CleanupGenerator {
  const analyse = (prereg: PreregBody, repoRoot: string, chosenKey: string) => {
    const chosen = chosenFromPrereg(prereg, chosenKey);
    const siblings = [CONTROL_VARIANT_KEY, ...prereg.variations.map((v) => v.key)];
    return { chosen, analysis: generateCleanup(repoRoot, prereg.flagKey, chosen, siblings) };
  };

  return {
    async plan({ prereg, repoRoot, chosenKey }) {
      const { chosen, analysis } = analyse(prereg, repoRoot, chosenKey);
      return buildPlan(prereg, analysis, chosen);
    },

    async generate({ prereg, repoRoot, chosenKey, outDir }): Promise<CleanupResult> {
      const { chosen, analysis } = analyse(prereg, repoRoot, chosenKey);
      const absOut = path.resolve(outDir);
      fs.mkdirSync(absOut, { recursive: true });
      const patchPath = path.join(absOut, "cleanup.patch");
      fs.writeFileSync(patchPath, analysis.patch, "utf8");

      const warnings = [...analysis.warnings];
      if (analysis.callSites.length === 0) {
        warnings.push(`No useExperiment()/getExperimentFlag() call for "${prereg.flagKey}" was found in ${analysis.repoRoot}; the patch is empty.`);
      }
      const validation = validatePatch(analysis.repoRoot, analysis.patch, opts);
      if (!validation.gitApplyCheck.ok) warnings.push(`git apply --check failed: ${validation.gitApplyCheck.output}`);
      if (!validation.typecheck.ok && !validation.typecheck.skipped) warnings.push(`the patched copy does not typecheck:\n${validation.typecheck.output}`);

      const result: CleanupResult = {
        plan: buildPlan(prereg, analysis, chosen),
        patchPath,
        patch: analysis.patch,
        files: analysis.outcomes
          .filter((o) => o.updated !== o.original)
          .map((o) => {
            const d = analysis.diffs.find((x) => x.path === o.relPath);
            return {
              path: o.relPath,
              callSitesCollapsed: o.callSitesCollapsed,
              deadBranchesRemoved: o.deadBranchesRemoved,
              importsRemoved: o.importsRemoved,
              linesAdded: d?.linesAdded ?? 0,
              linesRemoved: d?.linesRemoved ?? 0,
            };
          }),
        validation,
        warnings,
        applyCommands:
          analysis.patch.trim() === ""
            ? []
            : applyCommands(prereg, analysis.repoRoot, patchPath, chosen.key, analysis.diffs.map((d) => d.path)),
      };
      return CleanupResultSchema.parse(result);
    },
  };
}
