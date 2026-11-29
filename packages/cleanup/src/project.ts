import fs from "node:fs";
import path from "node:path";
import { Project, ts, type SourceFile } from "ts-morph";

const SOURCE_GLOB = "**/*.{ts,tsx,js,jsx,mts,cts}";
const IGNORED = ["!**/node_modules/**", "!**/dist/**", "!**/build/**", "!**/.git/**", "!**/.scratch/**", "!**/*.d.ts"];

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Loads the target repo read-only (nothing is ever saved). Uses its tsconfig when present, and also picks up stray sources. */
export function loadProject(repoRoot: string): Project {
  const tsconfig = path.join(repoRoot, "tsconfig.json");
  const project = fs.existsSync(tsconfig)
    ? new Project({ tsConfigFilePath: tsconfig })
    : new Project({
        compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true },
      });
  project.addSourceFilesAtPaths([path.join(repoRoot, SOURCE_GLOB), ...IGNORED.map((g) => (g.startsWith("!") ? `!${path.join(repoRoot, g.slice(1))}` : g))]);
  return project;
}

/** Project source files that live inside the repo (not dependencies, not declaration files), sorted for determinism. */
export function repoSourceFiles(project: Project, repoRoot: string): SourceFile[] {
  const prefix = repoRoot.endsWith(path.sep) ? repoRoot : repoRoot + path.sep;
  return project
    .getSourceFiles()
    .filter((sf) => {
      const p = sf.getFilePath();
      return p.startsWith(toPosix(prefix)) && !p.includes("/node_modules/") && !sf.isDeclarationFile();
    })
    .sort((a, b) => a.getFilePath().localeCompare(b.getFilePath()));
}
