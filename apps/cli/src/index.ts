import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultCtx, runCli } from "./main.js";

export { runCli, buildProgram, defaultCtx } from "./main.js";
export { runDemo, DEMO_COOLDOWN_SECONDS, defaultDemoRepo, type DemoOptions, type DemoResult, type DemoScenario } from "./demo.js";
export type { Ctx, Io, Prompter } from "./context.js";
export { createDemoPrompter } from "./prompt.js";

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  // Optional .env in the working directory; never overrides variables already set.
  try {
    process.loadEnvFile(".env");
  } catch {
    // no .env file: fine
  }
  process.exitCode = await runCli(process.argv.slice(2), defaultCtx());
}
