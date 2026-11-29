import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { ExpilotError } from "@expilot/contracts";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".scratch",
  "experiments",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".vite",
  "target",
]);

export const MAX_FILES = 5000;
export const MAX_FILE_BYTES = 1_000_000;

export type FileKind = "source" | "manifest" | "text";

/**
 * Names that point at secrets, whatever the extension (`.env`, `.env.json`, `.env.local.yaml`, `secrets.yaml`, `creds.json`,
 * `*.pem`, `id_rsa`, `.npmrc`). Never read: grep results go to an LLM provider.
 */
const SECRET_NAME_RE =
  /^\.env|^\.npmrc$|^\.netrc$|^\.pypirc$|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|p12|pfx|key|keystore|jks)$|secret|credential|passw(?:or)?d|private[-_]?key|api[-_]?keys?|(?:^|[-_.])(?:creds?|tokens?)(?:[-_.]|$)/i;

export function isSecretBearingName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

export function classifyFile(name: string): FileKind | null {
  if (isSecretBearingName(name)) return null;
  if (name === "package.json" || name === "pyproject.toml" || /^requirements.*\.txt$/.test(name)) return "manifest";
  if (/\.min\.[cm]?js$/.test(name)) return null;
  if (/\.(?:[cm]?[jt]sx?|py)$/.test(name)) return "source";
  // Secret-bearing names (`.env*`, secrets.*, credentials.*, keys) were excluded above.
  if (/\.(?:json|md|ya?ml|toml|txt)$/.test(name)) return "text";
  return null;
}

export interface RepoFile {
  /** Path relative to the root, forward slashes. */
  rel: string;
  abs: string;
  kind: FileKind;
}

/** Resolve and validate the root; throws a clear error when it is not a directory. */
export async function resolveRoot(root: string): Promise<string> {
  const abs = resolve(root);
  let s;
  try {
    s = await stat(abs);
  } catch (e) {
    throw new ExpilotError(`Repo path does not exist: ${abs}`, "EXPILOT_ERROR", { cause: e });
  }
  if (!s.isDirectory()) throw new ExpilotError(`Repo path is not a directory: ${abs}`);
  return abs;
}

/** Deterministic (sorted) walk. Skips symlinks, vendored/build dirs, secret-bearing file and directory names (see isSecretBearingName) and very large files. */
export async function walkRepo(rootAbs: string): Promise<RepoFile[]> {
  const out: RepoFile[] = [];
  const visit = async (dir: string): Promise<void> => {
    if (out.length >= MAX_FILES) return;
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.isSymbolicLink()) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !isSecretBearingName(e.name)) await visit(abs);
      } else if (e.isFile()) {
        const kind = classifyFile(e.name);
        if (kind === null) continue;
        const s = await stat(abs);
        if (s.size > MAX_FILE_BYTES) continue;
        out.push({ rel: relative(rootAbs, abs).split(sep).join("/"), abs, kind });
      }
    }
  };
  await visit(rootAbs);
  return out;
}

export async function readText(file: RepoFile): Promise<string> {
  return readFile(file.abs, "utf8");
}
