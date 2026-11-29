import { createTwoFilesPatch } from "diff";

export interface FileDiff {
  readonly path: string;
  readonly diff: string;
  readonly linesAdded: number;
  readonly linesRemoved: number;
}

/** git-style unified diff for one file (`diff --git`, `---`, `+++`, hunks) that `git apply` accepts. */
export function diffFile(relPath: string, original: string, updated: string): FileDiff | null {
  if (original === updated) return null;
  const raw = createTwoFilesPatch(`a/${relPath}`, `b/${relPath}`, original, updated, undefined, undefined, { context: 3 });
  const lines = raw.split("\n");
  const start = lines.findIndex((l) => l.startsWith("--- "));
  const body = lines.slice(start);
  let linesAdded = 0;
  let linesRemoved = 0;
  let inHunk = false;
  for (const l of body) {
    if (l.startsWith("@@")) inHunk = true;
    else if (inHunk && l.startsWith("+")) linesAdded += 1;
    else if (inHunk && l.startsWith("-")) linesRemoved += 1;
  }
  return { path: relPath, diff: `diff --git a/${relPath} b/${relPath}\n${body.join("\n")}`, linesAdded, linesRemoved };
}

export function joinPatch(diffs: readonly FileDiff[]): string {
  return diffs.map((d) => (d.diff.endsWith("\n") ? d.diff : `${d.diff}\n`)).join("");
}
