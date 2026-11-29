import { Command, CommanderError } from "commander";
import { ExpilotError } from "@expilot/contracts";
import { registerCommands } from "./commands.js";
import { defaultApprover, defaultMakeRuntime, processIo, type Ctx } from "./context.js";
import { CliError, exitCodeFor } from "./output.js";
import { GateNeedsTerminalError, createInteractivePrompter } from "./prompt.js";

export function defaultCtx(overrides: Partial<Ctx> = {}): Ctx {
  const env = overrides.env ?? process.env;
  return {
    env,
    io: processIo,
    prompter: createInteractivePrompter(),
    makeRuntime: defaultMakeRuntime,
    approver: defaultApprover(env),
    cwd: process.cwd(),
    ...overrides,
  };
}

export function buildProgram(ctx: Ctx): Command {
  const program = new Command("expilot")
    .description("ExPilot: the experiment closer for Flagsmith Experimentation. Pre-register, read out honestly, close behind a human gate.")
    .option("--json", "machine output: one JSON document on stdout (watch: one JSON event per line), logs on stderr")
    .option("--experiments-dir <path>", "where experiments/<key>/ state lives (default ./experiments)")
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({ writeOut: (s) => ctx.io.out(s.replace(/\n$/, "")), writeErr: (s) => ctx.io.err(s.replace(/\n$/, "")) });
  registerCommands(program, ctx);
  for (const c of program.commands) {
    c.exitOverride();
    for (const sub of c.commands) sub.exitOverride();
  }
  return program;
}

/** Runs the CLI; returns the process exit code instead of exiting (tests call this). */
export async function runCli(argv: string[], ctx: Ctx = defaultCtx()): Promise<number> {
  const json = argv.includes("--json");
  try {
    await buildProgram(ctx).parseAsync(argv, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError) {
      if (e.exitCode === 0) return 0;
      // Usage errors honour the --json contract too: one {error:{code,message}} document on stdout.
      if (json) ctx.io.out(JSON.stringify({ error: { code: "USAGE", message: e.message.replace(/^error:\s*/, "") } }, null, 2));
      return 2;
    }
    if (e instanceof CliError && e.silent) return e.exitCode;
    const code = e instanceof ExpilotError || e instanceof CliError ? e.code : e instanceof GateNeedsTerminalError ? "GATE_NEEDS_TERMINAL" : "ERROR";
    const message = e instanceof Error ? e.message : String(e);
    if (json) ctx.io.out(JSON.stringify({ error: { code, message } }, null, 2));
    else ctx.io.err(`error: ${message}`);
    return e instanceof GateNeedsTerminalError ? 4 : exitCodeFor(e);
  }
}
