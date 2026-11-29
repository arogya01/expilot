import { input } from "@inquirer/prompts";
import type { Prompter } from "./context.js";

/**
 * Interactive typed confirmation. Needs a real terminal on stdin: a piped or scripted stdin is refused so a
 * script (or an agent driving the CLI) cannot answer a gate on a human's behalf. Prompts go to stderr so
 * `--json` stdout stays one clean JSON document.
 */
export function createInteractivePrompter(): Prompter {
  return {
    interactive: true,
    async typed({ message }): Promise<string> {
      if (!process.stdin.isTTY) {
        throw new GateNeedsTerminalError();
      }
      return input({ message, required: true }, { output: process.stderr });
    },
  };
}

export class GateNeedsTerminalError extends Error {
  constructor() {
    super("This gate needs a human at an interactive terminal (stdin is not a TTY). Run it in a terminal, or use the console.");
    this.name = "GateNeedsTerminalError";
  }
}

/** Demo only: answers with the expected text and prints it as a visible, labelled line. Never used for real commands. */
export function createDemoPrompter(echo: (line: string) => void, answers: string[] = []): Prompter {
  return {
    interactive: false,
    async typed({ expected }): Promise<string> {
      echo(`[demo] human typed: ${expected}`);
      answers.push(expected);
      return expected;
    },
  };
}
