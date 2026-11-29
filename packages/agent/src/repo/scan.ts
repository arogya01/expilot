import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  MIN_SDK_VERSIONS,
  type EventsUrlUsage,
  type FlagUsage,
  type RepoScan,
  type SdkDependency,
  type SdkName,
  type TrackedEvent,
} from "@expilot/contracts";
import { classifyFile, readText, resolveRoot, walkRepo, type RepoFile } from "./files.js";
import { lowestVersionOfRange, meetsMinimum, parseVersion } from "./semver.js";
import { langOf, lineOf, lineStarts, stripComments, type Lang } from "./strip.js";

const NPM_SDKS: readonly SdkName[] = ["@flagsmith/flagsmith", "@flagsmith/nodejs"];
const DEP_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const v: unknown = JSON.parse(await readFile(path, "utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Installed version (node_modules) or lockfile version, searching from the manifest dir up to the repo root. */
async function resolveNpmVersion(rootAbs: string, manifestDir: string, name: string): Promise<string | null> {
  let dir = manifestDir;
  for (;;) {
    const installed = await readJson(join(dir, "node_modules", ...name.split("/"), "package.json"));
    if (typeof installed?.version === "string") return installed.version;
    const lock = await readJson(join(dir, "package-lock.json"));
    if (lock) {
      const pkgs = lock.packages as Record<string, { version?: unknown }> | undefined;
      const v1 = lock.dependencies as Record<string, { version?: unknown }> | undefined;
      const v = pkgs?.[`node_modules/${name}`]?.version ?? v1?.[name]?.version;
      if (typeof v === "string") return v;
    }
    if (dir === rootAbs || dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
}

function meets(name: SdkName, basis: string | null, isLegacyNpm: boolean): boolean {
  // The npm package `flagsmith` is the legacy JS client (10.x) without experiments. The 6.3.0 floor is the Python SDK's.
  if (isLegacyNpm || basis === null) return false;
  const v = parseVersion(basis);
  return v !== null && meetsMinimum(v, MIN_SDK_VERSIONS[name]);
}

async function scanPackageJson(rootAbs: string, file: RepoFile): Promise<SdkDependency[]> {
  const json = await readJson(file.abs);
  if (!json) return [];
  const found = new Map<string, string>();
  for (const section of DEP_SECTIONS) {
    const deps = json[section];
    if (deps === null || typeof deps !== "object") continue;
    for (const [name, range] of Object.entries(deps as Record<string, unknown>)) {
      if ((NPM_SDKS as readonly string[]).includes(name) || name === "flagsmith") {
        if (typeof range === "string" && !found.has(name)) found.set(name, range);
      }
    }
  }
  const out: SdkDependency[] = [];
  for (const [name, declared] of found) {
    const sdk = name as SdkName;
    const resolved = await resolveNpmVersion(rootAbs, dirname(file.abs), name);
    const lowest = lowestVersionOfRange(declared);
    const basis = resolved ?? (lowest ? `${lowest.major}.${lowest.minor}.${lowest.patch}${lowest.prerelease ? "-pre" : ""}` : null);
    out.push({ name: sdk, declared, resolved, file: file.rel, meetsMinimum: meets(sdk, basis, name === "flagsmith") });
  }
  return out;
}

function pythonDeclared(text: string, fileName: string): string | null {
  if (fileName === "pyproject.toml") {
    const arr = /["']flagsmith(?:\[[^\]]*\])?\s*([<>=!~][^"']*)?["']/.exec(text);
    if (arr) return (arr[1] ?? "").trim() || "*";
    const poetry = /^\s*flagsmith\s*=\s*["']([^"']+)["']/m.exec(text);
    return poetry?.[1]?.trim() ?? null;
  }
  for (const line of text.split("\n")) {
    const m = /^\s*flagsmith(?![\w.-])(?:\[[^\]]*\])?\s*([<>=!~][^#;]*)?/i.exec(line);
    if (m) return (m[1] ?? "").trim() || "*";
  }
  return null;
}

function scanPythonManifest(file: RepoFile, text: string): SdkDependency[] {
  const declared = pythonDeclared(text, file.rel.split("/").pop() ?? file.rel);
  if (declared === null) return [];
  const pinned = /^==\s*(\d[\w.-]*)$/.exec(declared.replace(/\s+/g, ""));
  const lowest = lowestVersionOfRange(declared);
  const basis = pinned?.[1] ?? (lowest ? `${lowest.major}.${lowest.minor}.${lowest.patch}` : null);
  return [{ name: "flagsmith", declared, resolved: pinned?.[1] ?? null, file: file.rel, meetsMinimum: meets("flagsmith", basis, false) }];
}

// ---------------------------------------------------------------------------
// Source scanning
// ---------------------------------------------------------------------------

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `const NAME = "literal"` (or `NAME = "literal"` in Python) in the same file. */
function resolveConst(text: string, ident: string): string | null {
  const re = new RegExp(`(?:^|[\\s;,(])(?:export\\s+)?(?:const|let|var)?\\s*${esc(ident)}\\s*(?::\\s*[\\w<>\\[\\]| .]+)?=\\s*(['"])([^'"\\\\\\n]*)\\1`, "m");
  const m = re.exec(text);
  return m?.[2] ?? null;
}

interface ArgMatch {
  /** String literal value, or the resolved constant; null when dynamic. */
  value: string | null;
  index: number;
}

/** First-argument string literal (or same-file constant) of calls to `names`. */
function findCalls(text: string, names: string, receiverRequired: boolean): ArgMatch[] {
  const prefix = receiverRequired ? "\\.\\s*" : "\\b";
  const re = new RegExp(`${prefix}(?:${names})\\s*\\(\\s*(?:(['"\`])([^'"\`\\\\\\n]*)\\1|([A-Za-z_$][\\w$]*))`, "g");
  const out: ArgMatch[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let value: string | null = m[2] ?? null;
    if (m[3] !== undefined) value = resolveConst(text, m[3]);
    out.push({ value: value !== null && value.includes("${") ? null : value, index: m.index });
  }
  return out;
}

function collectTrackedEvents(file: RepoFile, text: string, starts: number[]): TrackedEvent[] {
  const out: TrackedEvent[] = [];
  for (const c of findCalls(text, "trackEvent|track_event", false)) {
    // `$`-prefixed names are rejected by the SDKs at runtime, so they can never feed a metric.
    if (c.value !== null && c.value !== "" && !c.value.startsWith("$")) out.push({ event: c.value, file: file.rel, line: lineOf(starts, c.index) });
  }
  return out;
}

function collectEventsUrls(file: RepoFile, text: string, starts: number[]): EventsUrlUsage[] {
  const out: EventsUrlUsage[] = [];
  const re = /\b(?:eventsApiUrl|events_api_url)\b\s*[:=]\s*([^\n]*)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const rhs = (m[1] ?? "").trim();
    const env =
      /(?:process\.env|import\.meta\.env)\.([A-Z0-9_]+)/.exec(rhs)?.[1] ??
      /(?:process\.env|import\.meta\.env)\[\s*['"]([A-Z0-9_]+)['"]\s*\]/.exec(rhs)?.[1] ??
      /os\.(?:environ\.get|getenv)\(\s*['"]([A-Z0-9_]+)['"]/.exec(rhs)?.[1] ??
      /os\.environ\[\s*['"]([A-Z0-9_]+)['"]\s*\]/.exec(rhs)?.[1] ??
      null;
    const cleaned = rhs.replace(/[,;)}\s]+$/, "");
    const literal = /^(['"`])([^'"`\\\n$]*)\1$/.exec(cleaned)?.[2] ?? null;
    const value = env === null ? literal : null;
    out.push({
      file: file.rel,
      line: lineOf(starts, m.index),
      value,
      envVar: env,
      ok: value === null ? null : /\/api$/.test(value.replace(/\/+$/, "")),
    });
  }
  return out;
}

const DISTINCTIVE_CALLS = "getExperimentFlag|get_experiment_flag|useExperiment";
const GENERIC_CALLS = "hasFeature|getValue|isFeatureEnabled|getFeatureValue|is_feature_enabled|get_feature_value|getFlag|get_flag";
const WINDOW_LINES = 80;

/** Names bound to the result of the call at `index`, e.g. `const { variant } = ...` or `const exp = ...`. */
function boundNames(text: string, index: number, lang: Lang): string[] {
  const before = text.slice(Math.max(0, index - 240), index).replace(/\s+$/, "");
  const names = new Set<string>(["variant"]);
  if (lang === "js") {
    const m = /(?:const|let|var)\s*(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:await\s+)?(?:[\w$]+\.)*$/.exec(before);
    const target = m?.[1];
    if (target?.startsWith("{")) {
      for (const entry of target.slice(1, -1).split(",")) {
        const local = entry.split(":").pop()?.split("=")[0]?.trim();
        if (local && /^[A-Za-z_$][\w$]*$/.test(local)) names.add(local);
      }
    } else if (target) {
      for (const suffix of ["", ".variant", ".value", ".feature_state_value"]) names.add(`${target}${suffix}`);
    }
  } else {
    const m = /([A-Za-z_]\w*)\s*=\s*(?:await\s+)?(?:[\w]+\.)*$/.exec(before);
    if (m?.[1]) for (const suffix of ["", ".variant", ".value", ".feature_state_value"]) names.add(`${m[1]}${suffix}`);
  }
  return [...names];
}

/** String literals compared against the call result (candidate variation keys), within a window after the call. */
function variationLiterals(text: string, starts: readonly number[], index: number, lang: Lang): string[] {
  const line = lineOf(starts, index);
  const endLine = Math.min(starts.length - 1, line - 1 + WINDOW_LINES);
  const window = text.slice(index, endLine + 1 < starts.length ? (starts[endLine + 1] ?? text.length) : text.length);
  const lits: string[] = [];
  const push = (s: string | undefined): void => {
    if (s !== undefined && s !== "" && !s.includes("${") && !lits.includes(s)) lits.push(s);
  };
  const lit = `(['"\`])([^'"\`\\\\\\n]*)\\1`;
  const cmp = "(?:===|!==|==|!=)";
  for (const name of boundNames(text, index, lang)) {
    const n = esc(name);
    const fwd = new RegExp(`(?<![\\w$.])${n}\\s*${cmp}\\s*${lit}`, "g");
    for (let m = fwd.exec(window); m; m = fwd.exec(window)) push(m[2]);
    const rev = new RegExp(`${lit}\\s*${cmp}\\s*${n}(?![\\w$])`, "g");
    for (let m = rev.exec(window); m; m = rev.exec(window)) push(m[2]);
    const sw = new RegExp(`switch\\s*\\(\\s*${n}\\s*\\)`).exec(window);
    if (sw) {
      const cases = new RegExp(`case\\s+(['"])([^'"\\\\\\n]*)\\1\\s*:`, "g");
      const tail = window.slice(sw.index);
      for (let m = cases.exec(tail); m; m = cases.exec(tail)) push(m[2]);
    }
  }
  return lits;
}

function collectFlagUsages(file: RepoFile, text: string, starts: number[], lang: Lang): FlagUsage[] {
  const out: FlagUsage[] = [];
  const callName = (index: number): string => /^[.\s]*([A-Za-z_$][\w$]*)/.exec(text.slice(index))?.[1] ?? "";
  for (const c of findCalls(text, DISTINCTIVE_CALLS, false)) {
    if (c.value === null || c.value === "") continue;
    out.push({
      flagKey: c.value,
      file: file.rel,
      line: lineOf(starts, c.index),
      call: callName(c.index),
      variationLiterals: variationLiterals(text, starts, c.index, lang),
    });
  }
  // Generic accessor names collide with unrelated libraries: only trust them in files that mention Flagsmith.
  if (/flagsmith/i.test(text)) {
    for (const c of findCalls(text, GENERIC_CALLS, true)) {
      if (c.value === null || c.value === "") continue;
      out.push({
        flagKey: c.value,
        file: file.rel,
        line: lineOf(starts, c.index),
        call: callName(c.index),
        variationLiterals: variationLiterals(text, starts, c.index, lang),
      });
    }
    const re = /\buseFlags\s*\(\s*\[([^\]]*)\]/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      for (const k of (m[1] ?? "").matchAll(/(['"])([^'"\\\n]+)\1/g)) {
        if (k[2]) out.push({ flagKey: k[2], file: file.rel, line: lineOf(starts, m.index), call: "useFlags", variationLiterals: [] });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Read-only scan of the target repo with plain fs + regex: Flagsmith SDK dependencies and versions, `eventsApiUrl`
 * options, `trackEvent` names, and flag usages with the string literals compared near each call.
 * Comments are ignored; `.env*` files are never read; symlinks and vendored/build directories are skipped.
 */
export async function scanRepo(root: string): Promise<RepoScan> {
  const rootAbs = await resolveRoot(root);
  const files = await walkRepo(rootAbs);
  const sdks: SdkDependency[] = [];
  const eventsUrls: EventsUrlUsage[] = [];
  const trackedEvents: TrackedEvent[] = [];
  const flagUsages: FlagUsage[] = [];
  let scannedFiles = 0;

  for (const file of files) {
    if (file.kind === "manifest") {
      if (file.rel.endsWith("package.json")) sdks.push(...(await scanPackageJson(rootAbs, file)));
      else sdks.push(...scanPythonManifest(file, await readText(file)));
      continue;
    }
    if (file.kind !== "source" || classifyFile(file.rel.split("/").pop() ?? "") !== "source") continue;
    scannedFiles++;
    const lang = langOf(file.rel);
    const raw = await readText(file);
    const text = stripComments(raw, lang);
    const starts = lineStarts(text);
    trackedEvents.push(...collectTrackedEvents(file, text, starts));
    eventsUrls.push(...collectEventsUrls(file, text, starts));
    flagUsages.push(...collectFlagUsages(file, text, starts, lang));
  }
  return { root: resolve(rootAbs), scannedFiles, sdks, eventsUrls, trackedEvents, flagUsages };
}
