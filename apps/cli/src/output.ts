import { ExpilotError } from "@expilot/contracts";
import type { Ctx } from "./context.js";

/** An error with a process exit code. Message is already user-facing. */
export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  /** The result was already printed; only the exit code matters (keeps --json at one document). */
  readonly silent: boolean;
  constructor(message: string, exitCode = 1, code = "CLI_ERROR", silent = false) {
    super(message);
    this.silent = silent;
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
  }
}

/** Exit codes: 1 generic, 2 usage/refused option, 3 preflight blocked, 4 gate declined or decision conflict, 5 cooldown. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof CliError) return e.exitCode;
  if (e instanceof ExpilotError) {
    switch (e.code) {
      case "PREFLIGHT_BLOCKED":
        return 3;
      case "APPROVAL":
      case "DECISION_CONFLICT":
        return 4;
      case "COOLDOWN":
        return 5;
      default:
        return 1;
    }
  }
  return 1;
}

export interface Out {
  json: boolean;
  /** Human text. In --json mode it goes to stderr so stdout stays one clean JSON document. */
  say(text: string): void;
  /** The command result: JSON on stdout in --json mode, otherwise the human rendering on stdout. */
  result(value: unknown, human: () => string): void;
  /** Newline-delimited JSON (used only by `watch --json`). */
  line(value: unknown): void;
}

export function makeOut(ctx: Ctx, json: boolean, secrets: readonly string[] = []): Out {
  const scrub = (text: string): string => {
    let out = text;
    for (const s of secrets) out = out.split(s).join("[REDACTED]");
    return out;
  };
  return {
    json,
    say: (text) => (json ? ctx.io.err(scrub(text)) : ctx.io.out(scrub(text))),
    result: (value, human) => (json ? ctx.io.out(scrub(JSON.stringify(value, null, 2))) : ctx.io.out(scrub(human()))),
    line: (value) => ctx.io.out(scrub(JSON.stringify(value))),
  };
}
