export type Lang = "js" | "py";

export function langOf(path: string): Lang {
  return path.endsWith(".py") ? "py" : "js";
}

/**
 * Replaces comments (and, for Python, triple-quoted docstrings) with spaces, keeping every newline so that
 * character offsets and line numbers stay identical to the original. String literals are preserved.
 * Single and double quoted strings end at the line break, which bounds the damage of regex literals or JSX
 * apostrophes confusing the scanner.
 */
export function stripComments(src: string, lang: Lang): string {
  const n = src.length;
  const out: string[] = new Array<string>(n);
  let i = 0;
  const keep = (from: number, to: number): void => {
    for (let k = from; k < to; k++) out[k] = src[k] ?? "";
  };
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) out[k] = src[k] === "\n" ? "\n" : " ";
  };
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (lang === "js" && c === "/" && next === "/") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      blank(i, j);
      i = j;
    } else if (lang === "js" && c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const j = end === -1 ? n : end + 2;
      blank(i, j);
      i = j;
    } else if (lang === "py" && c === "#") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      blank(i, j);
      i = j;
    } else if (lang === "py" && (c === '"' || c === "'") && src.startsWith(c.repeat(3), i)) {
      const end = src.indexOf(c.repeat(3), i + 3);
      const j = end === -1 ? n : end + 3;
      blank(i, j);
      i = j;
    } else if (c === '"' || c === "'" || (lang === "js" && c === "`")) {
      const multiline = c === "`";
      let j = i + 1;
      while (j < n) {
        const d = src[j];
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === c) {
          j++;
          break;
        }
        if (d === "\n" && !multiline) break;
        j++;
      }
      j = Math.min(j, n);
      keep(i, j);
      i = j;
    } else {
      out[i] = c ?? "";
      i++;
    }
  }
  return out.join("");
}

/** Start offset of every line, for offset -> 1-based line lookups. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

export function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}
