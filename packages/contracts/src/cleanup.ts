import { z } from "zod";
import type { PreregBody } from "./prereg.js";

/**
 * Cleanup: collapse experiment call sites in the target repo to the chosen variation (ts-morph), remove dead
 * branches and now-unused experiment hooks/imports, emit a unified diff, validate it. NEVER auto-applies.
 */

export const CallSiteKindSchema = z.enum([
  "getExperimentFlag",
  "useExperiment",
  "if_else",
  "ternary",
  "switch",
  "logical_and",
  "literal_compare",
  "unsupported",
]);
export type CallSiteKind = z.infer<typeof CallSiteKindSchema>;

export const CleanupCallSiteSchema = z.strictObject({
  file: z.string(),
  line: z.number().int().positive(),
  kind: CallSiteKindSchema,
  /** "collapse" rewrites it; "manual" means ExPilot could not safely rewrite it (listed in warnings). */
  action: z.enum(["collapse", "manual"]),
  note: z.string().nullable(),
});
export type CleanupCallSite = z.infer<typeof CleanupCallSiteSchema>;

export const CleanupPlanSchema = z.strictObject({
  experimentKey: z.string(),
  flagKey: z.string(),
  repoRoot: z.string(),
  /** The variation (or "control") that becomes the only behaviour. */
  chosenKey: z.string(),
  /** Literal the chosen key resolves to (from prereg control/variations). */
  chosenValue: z.union([z.string(), z.number(), z.boolean()]),
  callSites: z.array(CleanupCallSiteSchema),
  filesToChange: z.array(z.string()),
});
export type CleanupPlan = z.infer<typeof CleanupPlanSchema>;

export const PatchValidationSchema = z.strictObject({
  /** `git apply --check` of cleanup.patch inside a temp copy of the repo. */
  gitApplyCheck: z.strictObject({ ok: z.boolean(), output: z.string() }),
  /** tsc --noEmit in the patched temp copy. `skipped` when the target repo has no tsconfig. */
  typecheck: z.strictObject({ ok: z.boolean(), skipped: z.boolean(), output: z.string() }),
});
export type PatchValidation = z.infer<typeof PatchValidationSchema>;

export const CleanupFileChangeSchema = z.strictObject({
  path: z.string(),
  callSitesCollapsed: z.number().int().nonnegative(),
  deadBranchesRemoved: z.number().int().nonnegative(),
  importsRemoved: z.array(z.string()),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
});

export const CleanupResultSchema = z.strictObject({
  plan: CleanupPlanSchema,
  /** experiments/<key>/cleanup.patch */
  patchPath: z.string(),
  /** Unified diff, paths relative to repo root (a/ b/ prefixes, applies with `git apply`). */
  patch: z.string(),
  files: z.array(CleanupFileChangeSchema),
  validation: PatchValidationSchema,
  warnings: z.array(z.string()),
  /** Exact commands the human runs. ExPilot prints them and never executes them. */
  applyCommands: z.array(z.string()),
});
export type CleanupResult = z.infer<typeof CleanupResultSchema>;

export interface CleanupGenerator {
  /** Read-only: find call sites and decide what would change. */
  plan(input: { prereg: PreregBody; repoRoot: string; chosenKey: string }): Promise<CleanupPlan>;
  /** Writes experiments dir patch file only (never the target repo), then validates in a temp copy. */
  generate(input: { prereg: PreregBody; repoRoot: string; chosenKey: string; outDir: string }): Promise<CleanupResult>;
}
