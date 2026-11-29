import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { DEMO_HYPOTHESIS, loadConfig, parseEffectSpec, type Runtime } from "@expilot/agent";
import type { AuditVerification, CloseResult, Decision, LaunchResult, ReadoutRecord, SimulationResult } from "@expilot/contracts";
import type { Ctx } from "./context.js";
import { runGate1, runGate2 } from "./gates.js";
import { CliError, type Out } from "./output.js";
import { createDemoPrompter } from "./prompt.js";
import { renderCleanup, renderLaunchResult, renderPlan, renderReadout, renderSimulation } from "./render.js";
import chalk from "chalk";

export type DemoScenario = "ship" | "rollback";

export interface DemoOptions {
  scenario: DemoScenario;
  users: number;
  repo?: string;
  experimentsDir?: string;
}

export interface DemoResult {
  scenario: DemoScenario;
  experimentKey: string;
  experimentsDir: string;
  preregSha256: string;
  /** Everything the scripted "human" typed at the gates (each also printed as "[demo] human typed: ..."). */
  gatesTyped: string[];
  launch: LaunchResult;
  simulation: SimulationResult;
  readout: ReadoutRecord;
  decision: Decision;
  /** Rollback scenario: the attempt to ship against the decision, and why it was refused. */
  refusedAttempt: { chosenKey: string; message: string } | null;
  close: CloseResult;
  audit: { verification: AuditVerification; types: string[] };
}

/** Demo-only cooldown: tiny so the whole loop (including the final results refresh) runs in seconds. */
export const DEMO_COOLDOWN_SECONDS = 1;

const SCENARIO_EFFECTS: Record<DemoScenario, (primaryEvent: string) => string> = {
  // A strong, real lift on the primary metric.
  ship: () => "complete_secure_checkout:+30%",
  // Same lift, but the guardrail (refund requests) gets much worse: the engine must ROLL_BACK despite the win.
  rollback: () => "complete_secure_checkout:+30%,complete_secure_checkout@refund_requested:+80%",
};

export function defaultDemoRepo(): string {
  return fileURLToPath(new URL("../../../demo/checkout-app", import.meta.url));
}

/**
 * The whole loop, offline: in-process mock Flagsmith + mock LLM + the checkout fixture. Gates are answered by a
 * scripted prompter ONLY here, and every answer is printed as "[demo] human typed: ...". Nothing outside the
 * temp experiments dir is written; the target repo is never modified.
 */
export async function runDemo(ctx: Ctx, out: Out, opts: DemoOptions, hooks: { onRuntime?: (rt: Runtime) => void } = {}): Promise<DemoResult> {
  const repo = opts.repo ?? defaultDemoRepo();
  if (!existsSync(repo)) throw new CliError(`demo repo not found at ${repo}`, 2, "DEMO_REPO_MISSING");
  const dir = opts.experimentsDir ?? (await mkdtemp(join(tmpdir(), "expilot-demo-")));
  // A clean, offline environment on purpose: the demo must never pick up real keys.
  const config = loadConfig({ EXPILOT_FLAGSMITH: "mock", EXPILOT_LLM: "mock", EXPILOT_EXPERIMENTS_DIR: dir });
  const rt = await ctx.makeRuntime(config, { cooldownSeconds: DEMO_COOLDOWN_SECONDS, pollIntervalSeconds: 0.1 });
  hooks.onRuntime?.(rt);
  const gatesTyped: string[] = [];
  const prompter = createDemoPrompter((line) => out.say(chalk.bold.magenta(line)), gatesTyped);
  const demoCtx: Ctx = { ...ctx, prompter };
  try {
    out.say(chalk.bold(`ExPilot demo (${opts.scenario}): offline, in-process mock Flagsmith + mock LLM on ${repo}`));
    out.say(chalk.dim(`Gates are auto-answered ONLY in this demo; each answer is printed as "[demo] human typed: ...". Experiments dir: ${dir}`));

    out.say(chalk.bold("\n> expilot plan"));
    const plan = await rt.services.plan({ hypothesis: DEMO_HYPOTHESIS, repoPath: repo });
    out.say(renderPlan(plan));
    const key = plan.prereg.body.experimentKey;

    out.say(chalk.bold(`\n> expilot launch ${key}`));
    const { launch } = await runGate1(demoCtx, rt, out, key, prompter);
    out.say(renderLaunchResult(launch));

    out.say(chalk.bold(`\n> expilot simulate ${key} --users ${opts.users}`));
    const effects = parseEffectSpec(SCENARIO_EFFECTS[opts.scenario](plan.prereg.body.primaryMetric.metric.event), plan.prereg.body.primaryMetric.metric.event);
    out.say(chalk.dim(`true effects configured: ${effects.map((e) => `${e.variation}@${e.event} ${e.relativeLift >= 0 ? "+" : ""}${(e.relativeLift * 100).toFixed(0)}%`).join(", ")}`));
    const simulation = await rt.services.simulate({ experimentKey: key, users: opts.users, effects });
    out.say(renderSimulation(simulation));

    out.say(chalk.bold(`\n> expilot watch ${key}`));
    const abort = new AbortController();
    let readout: ReadoutRecord | null = null;
    for await (const event of rt.services.watch(key, { signal: abort.signal })) {
      if (event.type === "tick") readout = event.readout;
      if (event.type === "terminal") break;
      if (event.type === "waiting" || event.type === "error") {
        abort.abort();
        throw new CliError(`demo readout did not reach a terminal decision (${event.type}); increase --users`, 1, "DEMO_NOT_TERMINAL");
      }
    }
    if (readout === null) throw new CliError("demo produced no readout", 1, "DEMO_NO_READOUT");
    out.say(renderReadout(readout));
    const decision = readout.decision;

    let refusedAttempt: DemoResult["refusedAttempt"] = null;
    if (decision.kind === "ROLL_BACK" || decision.kind === "INVALID") {
      out.say(chalk.bold(`\n> expilot close ${key} complete_secure_checkout   (trying to ship against the decision)`));
      const attempt = "complete_secure_checkout";
      try {
        await runGate2(demoCtx, rt, { ...out, say: () => undefined }, key, attempt, undefined, prompter);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        refusedAttempt = { chosenKey: attempt, message };
        out.say(chalk.red(`REFUSED: ${message.replace(/^Refused: /, "")}`));
      }
      if (refusedAttempt === null) throw new CliError("demo safety check failed: ExPilot allowed a close against the decision without override", 1, "DEMO_GATE_BROKEN");
    }

    const chosen = decision.allowedCloseKeys[0];
    if (chosen === undefined) throw new CliError("demo decision allows no close key", 1, "DEMO_NO_CLOSE_KEY");
    // The demo cooldown is 1s; waiting it out lets close() refresh results once more so they become final.
    await new Promise((r) => setTimeout(r, DEMO_COOLDOWN_SECONDS * 1000 + 100));
    out.say(chalk.bold(`\n> expilot close ${key} ${chosen}`));
    const { close } = await runGate2(demoCtx, rt, out, key, chosen, undefined, prompter);
    out.say(chalk.green(`Closed: rolled out ${chosen} (decision ${decision.kind}).`));
    for (const note of close.notes ?? []) out.say(chalk.yellow(`! ${note}`));
    if (close.cleanup) out.say(renderCleanup(close.cleanup));

    out.say(chalk.bold(`\n> expilot audit verify ${key}`));
    const verification = await rt.services.auditVerify(key);
    const events = await rt.services.audit(key);
    out.say(verification.ok ? chalk.green(`audit chain OK: ${verification.count} events, each hashed to the previous`) : chalk.red(`audit chain BROKEN at seq ${verification.brokenAtSeq}: ${verification.reason}`));

    return {
      scenario: opts.scenario,
      experimentKey: key,
      experimentsDir: dir,
      preregSha256: plan.prereg.lock.currentSha256,
      gatesTyped,
      launch,
      simulation,
      readout,
      decision,
      refusedAttempt,
      close,
      audit: { verification, types: events.map((e) => e.type) },
    };
  } finally {
    await rt.close();
  }
}
