import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ExperimentStateSchema,
  ExpilotError,
  PreRegistrationSchema,
  ReadoutRecordSchema,
  type ExperimentState,
  type ExperimentStore,
  type PreRegistration,
  type ReadoutRecord,
} from "@expilot/contracts";

const KEY_RE = /^[-a-zA-Z0-9_]+$/;

function assertKey(key: string): void {
  if (!KEY_RE.test(key)) throw new ExpilotError(`Invalid experiment key ${JSON.stringify(key)}: use letters, digits, "-" and "_"`);
}

async function readJson(path: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ExpilotError(`${what} not found at ${path}`);
    throw e;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new ExpilotError(`${what} at ${path} is not valid JSON`, "EXPILOT_ERROR", { cause: e });
  }
}

/** Write via a temp file + rename so a crash never leaves a half-written prereg/state. */
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

/** Readout file names are the ISO timestamp with ":" and "." replaced by "-" (sorts chronologically). */
function readoutFileName(at: string): string {
  return `${at.replace(/[:.]/g, "-")}.json`;
}

/**
 * experiments/<key>/{prereg.json,state.json,readouts/*.json}. Everything read is re-validated with zod, so a
 * hand-edited file fails loudly instead of flowing into decisions. Prereg overwrites are the service's
 * responsibility (amendment path); the store only persists what it is given.
 */
export function createFileExperimentStore(dir: string): ExperimentStore {
  const rootDir = resolve(dir);
  const pathFor = (key: string, ...segments: string[]): string => {
    assertKey(key);
    return join(rootDir, key, ...segments);
  };

  return {
    rootDir,
    pathFor,

    async listKeys(): Promise<string[]> {
      let entries;
      try {
        entries = await readdir(rootDir, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
      const keys: string[] = [];
      for (const e of entries) {
        if (!e.isDirectory() || !KEY_RE.test(e.name)) continue;
        try {
          await readFile(join(rootDir, e.name, "prereg.json"), "utf8");
          keys.push(e.name);
        } catch {
          // a directory without a prereg is not an experiment
        }
      }
      return keys.sort();
    },

    async exists(key: string): Promise<boolean> {
      try {
        await readFile(pathFor(key, "prereg.json"), "utf8");
        return true;
      } catch {
        return false;
      }
    },

    async readPrereg(key: string): Promise<PreRegistration> {
      return PreRegistrationSchema.parse(await readJson(pathFor(key, "prereg.json"), `prereg of experiment "${key}"`));
    },

    async writePrereg(key: string, prereg: PreRegistration): Promise<void> {
      const parsed = PreRegistrationSchema.parse(prereg);
      await mkdir(pathFor(key), { recursive: true });
      await writeJsonAtomic(pathFor(key, "prereg.json"), parsed);
    },

    async readState(key: string): Promise<ExperimentState> {
      return ExperimentStateSchema.parse(await readJson(pathFor(key, "state.json"), `state of experiment "${key}"`));
    },

    async writeState(key: string, state: ExperimentState): Promise<void> {
      const parsed = ExperimentStateSchema.parse(state);
      await mkdir(pathFor(key), { recursive: true });
      await writeJsonAtomic(pathFor(key, "state.json"), parsed);
    },

    async saveReadout(key: string, record: ReadoutRecord): Promise<string> {
      const parsed = ReadoutRecordSchema.parse(record);
      const dirPath = pathFor(key, "readouts");
      await mkdir(dirPath, { recursive: true });
      const path = join(dirPath, readoutFileName(parsed.at));
      await writeJsonAtomic(path, parsed);
      return path;
    },

    async latestReadout(key: string): Promise<ReadoutRecord | null> {
      let names: string[];
      try {
        names = (await readdir(pathFor(key, "readouts"))).filter((n) => n.endsWith(".json")).sort();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      const last = names[names.length - 1];
      if (last === undefined) return null;
      return ReadoutRecordSchema.parse(await readJson(pathFor(key, "readouts", last), "readout"));
    },
  };
}
