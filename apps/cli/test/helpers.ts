import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { afterAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { defaultCtx } from "../src/main.js";
import type { Ctx, Io, Prompter } from "../src/context.js";
import { defaultDemoRepo } from "../src/demo.js";

export const sh = promisify(execFile);

export interface Captured {
  io: Io;
  out: string[];
  err: string[];
  text(): string;
}

/** Strips ANSI so assertions do not depend on colour support. */
export const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");

export function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (t) => void out.push(plain(t)), err: (t) => void err.push(plain(t)) },
    text: () => [...out, ...err].join("\n"),
  };
}

export const neverPrompter: Prompter = {
  interactive: false,
  typed: () => Promise.reject(new Error("a gate was reached in a test that must not answer gates")),
};

const tmpDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A throwaway directory, removed when the test file finishes. */
export async function tmpDir(prefix = "expilot-cli-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

export function testCtx(cap: Captured, over: Partial<Ctx> = {}): Ctx {
  return defaultCtx({ env: {}, io: cap.io, prompter: neverPrompter, approver: "test-human", cwd: tmpdir(), ...over });
}

/** Copies the checkout fixture to a throwaway git repo so `git apply` can be tried for real. */
export async function fixtureGitCopy(): Promise<string> {
  const dir = await tmpDir("expilot-fixture-");
  await cp(defaultDemoRepo(), dir, { recursive: true, filter: (src) => !src.includes("node_modules") });
  await sh("git", ["init", "-q"], { cwd: dir });
  return dir;
}

export async function readJsonl(path: string): Promise<Record<string, unknown>[]> {
  return (await readFile(path, "utf8")).split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
}
