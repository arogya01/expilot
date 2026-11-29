/** Minimal unified-diff parser for the cleanup viewer. Handles multi-file diffs with `diff --git` or ---/+++ headers. */

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}
export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}
export interface DiffFile {
  path: string;
  status: "modified" | "added" | "deleted";
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

const stripPrefix = (p: string): string => p.replace(/^[ab]\//, "").replace(/\t.*$/, "");

export function parseUnifiedDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let oldPath = "";
  const start = (path: string): DiffFile => {
    const f: DiffFile = { path, status: "modified", added: 0, removed: 0, hunks: [] };
    files.push(f);
    return f;
  };
  for (const raw of patch.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      file = start(m?.[2] ?? "unknown");
      hunk = null;
      oldPath = "";
      continue;
    }
    if (line.startsWith("--- ") && (hunk === null || hunk.lines.length === 0)) {
      oldPath = stripPrefix(line.slice(4));
      if (file === null || file.hunks.length > 0) file = null;
      continue;
    }
    if (line.startsWith("+++ ") && hunk === null) {
      const newPath = stripPrefix(line.slice(4));
      file ??= start(newPath === "/dev/null" ? oldPath : newPath);
      if (oldPath === "/dev/null") file.status = "added";
      else if (newPath === "/dev/null") file.status = "deleted";
      continue;
    }
    if (file === null) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === null) continue;
    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: line.slice(1), oldNo: null, newNo: newNo++ });
      file.added++;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++, newNo: null });
      file.removed++;
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ kind: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}
