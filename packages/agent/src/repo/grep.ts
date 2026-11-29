import { ExpilotError } from "@expilot/contracts";
import { scrubSecrets } from "../audit/redact.js";
import { readText, resolveRoot, walkRepo } from "./files.js";

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export interface GrepResult {
  query: string;
  matches: GrepMatch[];
  truncated: boolean;
}

export const MAX_GREP_MATCHES = 40;
const MAX_QUERY_LENGTH = 200;
const MAX_LINE_CHARS = 200;

/**
 * Read-only literal (case-insensitive) substring search over the target repo. Deliberately NOT a regex search:
 * the query comes from an LLM, and an attacker-influenced regex is a ReDoS risk. Never leaves the repo root,
 * never follows symlinks, never reads secret-bearing files (`.env*`, `.env.json`, secrets.*, keys), only greps source and manifests,
 * and scrubs secret-looking text from every returned line.
 */
export async function grepRepo(root: string, query: string, maxMatches = MAX_GREP_MATCHES): Promise<GrepResult> {
  if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
    throw new ExpilotError(`grep query must be 1-${MAX_QUERY_LENGTH} characters`);
  }
  const needle = query.toLowerCase();
  const rootAbs = await resolveRoot(root);
  const matches: GrepMatch[] = [];
  let truncated = false;
  // Source and manifests only (docs/yaml/json can hold anything), and never a secret-bearing file name (walkRepo).
  outer: for (const file of (await walkRepo(rootAbs)).filter((f) => f.kind !== "text")) {
    const lines = (await readText(file)).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!line.toLowerCase().includes(needle)) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        break outer;
      }
      matches.push({ file: file.rel, line: i + 1, text: scrubSecrets(line.trim()).slice(0, MAX_LINE_CHARS) });
    }
  }
  return { query, matches, truncated };
}
