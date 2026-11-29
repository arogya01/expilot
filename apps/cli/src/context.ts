import { userInfo } from "node:os";
import { loadConfig, createRuntime, type Runtime, type RuntimeDeps } from "@expilot/agent";
import type { ExpilotConfig, GateRequest } from "@expilot/contracts";

/** Where output goes. Tests capture it; the real CLI writes to the process streams. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
}

export const processIo: Io = {
  out: (t) => void process.stdout.write(`${t}\n`),
  err: (t) => void process.stderr.write(`${t}\n`),
};

/** Asks a human to TYPE something. The only way a gate answer enters ExPilot. */
export interface Prompter {
  /** `expected` is only used by scripted demo prompters; an interactive prompter never reveals or fills it. */
  typed(question: { message: string; expected: string; gate: GateRequest["gate"] | "override" }): Promise<string>;
  /** True when a real human types the answers (interactive terminal). */
  readonly interactive: boolean;
}

export interface GlobalOptions {
  json: boolean;
  experimentsDir?: string;
}

export interface Ctx {
  env: Record<string, string | undefined>;
  io: Io;
  prompter: Prompter;
  /** Creates the runtime for a command. Injectable so tests control clock, cooldown and mock. */
  makeRuntime(config: ExpilotConfig, deps?: RuntimeDeps): Promise<Runtime>;
  /** Who is approving (OS user). Never an agent-like name. */
  approver: string;
  cwd: string;
}

export function defaultApprover(env: Record<string, string | undefined>): string {
  try {
    return userInfo().username;
  } catch {
    return env.USER ?? env.USERNAME ?? "operator";
  }
}

export function configFor(ctx: Ctx, opts: GlobalOptions): ExpilotConfig {
  const env = { ...ctx.env };
  if (opts.experimentsDir) env.EXPILOT_EXPERIMENTS_DIR = opts.experimentsDir;
  // loadConfig resolves a relative experiments dir against process.cwd(); keep it relative to ctx.cwd instead.
  if (env.EXPILOT_EXPERIMENTS_DIR === undefined) env.EXPILOT_EXPERIMENTS_DIR = `${ctx.cwd}/experiments`;
  return loadConfig(env);
}

export const defaultMakeRuntime = (config: ExpilotConfig, deps: RuntimeDeps = {}): Promise<Runtime> => createRuntime(config, deps);

/** Secrets that must never reach stdout/stderr. Used to scrub JSON output as a last line of defence. */
export function secretsOf(config: ExpilotConfig): string[] {
  return [config.orgApiKey, config.environmentKey, config.serverKey, config.anthropicApiKey].filter((s): s is string => !!s && s.length >= 8);
}
