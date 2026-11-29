import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { DEMO_HYPOTHESIS, createRuntime, loadConfig } from "@expilot/agent";
import { createConsoleApp } from "./app.js";

const DEFAULT_PORT = 4317;
const HOST = "127.0.0.1";

async function main(): Promise<void> {
  // `npm run console` runs this workspace script from apps/console; relative paths (experiments dir, repo paths typed
  // into the UI) must resolve against the directory the user ran npm from, exactly like the CLI.
  const invokedFrom = process.env["INIT_CWD"];
  if (invokedFrom && invokedFrom !== process.cwd()) process.chdir(invokedFrom);
  const config = loadConfig(process.env);
  const runtime = await createRuntime(config);
  const here = dirname(fileURLToPath(import.meta.url));
  const portEnv = process.env["EXPILOT_CONSOLE_PORT"];
  const port = portEnv && /^\d+$/.test(portEnv) ? Number(portEnv) : DEFAULT_PORT;

  const loginCode = randomBytes(24).toString("hex");
  const gates = process.env["EXPILOT_CONSOLE_GATES"] === "cli-only" ? "cli-only" : "console";
  const app = createConsoleApp({
    runtime,
    csrfToken: randomBytes(24).toString("hex"),
    loginCode,
    gates,
    webRoot: resolve(here, "../../dist"),
    demoHypothesis: DEMO_HYPOTHESIS,
    demoRepo: resolve(here, "../../../../demo/checkout-app"),
  });

  const server = serve({ fetch: app.fetch, port, hostname: HOST }, (info) => {
    console.log(`ExPilot console (flagsmith=${config.flagsmith}, llm=${config.llm}, gates=${gates}).`);
    console.log(`Open this one-time login URL in your browser (it works once):\n\n  http://${HOST}:${info.port}/login?code=${loginCode}\n`);
    if (gates === "console") console.log("Anyone who can read this terminal output can log in and approve gates. For a read-only console set EXPILOT_CONSOLE_GATES=cli-only.");
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    console.error(e.code === "EADDRINUSE" ? `Port ${port} is in use. Set EXPILOT_CONSOLE_PORT to another port.` : String(e));
    void runtime.close().finally(() => process.exit(1));
  });
  const stop = (): void => {
    server.close();
    void runtime.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
