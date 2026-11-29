import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import { parseEffectSpec, startMockFlagsmith, type Runtime } from "@expilot/agent";
import { PreregBodySchema, type ExpilotServices } from "@expilot/contracts";
import { configFor, secretsOf, type Ctx, type GlobalOptions } from "./context.js";
import { runDemo, type DemoScenario } from "./demo.js";
import { defaultCloseKey, prompterFor, runAmend, runGate1, runGate2, simulateApprovals } from "./gates.js";
import { CliError, makeOut, type Out } from "./output.js";
import {
  decisionBanner,
  renderAudit,
  renderCleanup,
  renderCloseDossier,
  renderLaunchResult,
  renderPlan,
  renderPreflight,
  renderReadout,
  renderSimulation,
  renderStatus,
  renderStatusList,
} from "./render.js";

type Opts = GlobalOptions & Record<string, unknown>;

interface Session {
  rt: Runtime;
  svc: ExpilotServices;
  out: Out;
  opts: Opts;
}

/** Builds the runtime for one command, runs `fn`, always closes the runtime (and the in-process mock). */
async function withSession<T>(ctx: Ctx, cmd: Command, fn: (s: Session) => Promise<T>): Promise<T> {
  const opts = cmd.optsWithGlobals<Opts>();
  const config = configFor(ctx, opts);
  const rt = await ctx.makeRuntime(config);
  const out = makeOut(ctx, opts.json === true, secretsOf(rt.config));
  try {
    return await fn({ rt, svc: rt.services, out, opts });
  } finally {
    await rt.close();
  }
}

/** The mock Flagsmith lives inside one process and starts empty. Commands after `launch` need it to remember. */
async function assertMockRemembers(s: Session, key: string): Promise<void> {
  if (s.rt.mock === null || s.rt.mock.state.experiments.length > 0) return;
  const view = await s.svc.get(key);
  if (view.state.flagsmith !== null) {
    throw new CliError(
      "EXPILOT_FLAGSMITH=mock is in-process and starts empty on every command, so this experiment's Flagsmith state is gone. " +
        "Run the whole loop with `expilot demo`, or keep one mock alive with `expilot mock serve` and point EXPILOT_FLAGSMITH=live at it.",
      2,
      "MOCK_EPHEMERAL",
    );
  }
}

function positiveInt(name: string, raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw new CliError(`${name} must be a positive integer, got ${JSON.stringify(raw)}`, 2, "USAGE");
  return Number(raw);
}

export function registerCommands(program: Command, ctx: Ctx): void {
  program
    .command("plan")
    .description("Draft a pre-registration from a hypothesis (LLM proposes, code decides), then lock it by sha256")
    .argument("<hypothesis>", "what you believe and why")
    .option("--repo <path>", "target repo to scan for existing trackEvent names and flag usages")
    .option("--key <key>", "force the experiment/flag key")
    .option("--demo-small", "demo-sized assumptions (baseline 15%, MDE +100%, no minimum duration: 121 identities per arm) so a few hundred simulated users can decide; not for real experiments")
    .action(async (hypothesis: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out, opts }) => {
        const plan = await svc.plan({
          hypothesis,
          ...(typeof opts.repo === "string" ? { repoPath: resolve(ctx.cwd, opts.repo) } : {}),
          ...(typeof opts.key === "string" ? { experimentKey: opts.key } : {}),
          ...(opts.demoSmall === true ? { preset: "demo-small" as const } : {}),
        });
        out.result(plan, () => `${renderPlan(plan)}\n\nNext: expilot launch ${plan.prereg.body.experimentKey}`);
      }),
    );

  program
    .command("amend")
    .description("Record an amendment to a locked pre-registration (never silent: new hash, reason and diff are audited)")
    .argument("<key>")
    .requiredOption("--file <path>", "JSON file with the complete replacement prereg body")
    .requiredOption("--reason <text>", "why the pre-registration changes")
    .option("--by <name>", "who amends (default: OS user)")
    .option("--yes", "mock mode only: auto-type the gate (never allowed against live Flagsmith)")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ rt, out, opts }) => {
        let raw: unknown;
        try {
          raw = JSON.parse(await readFile(resolve(ctx.cwd, String(opts.file)), "utf8"));
        } catch (e) {
          throw new CliError(`cannot read ${String(opts.file)}: ${e instanceof Error ? e.message : String(e)}`, 2, "USAGE");
        }
        const parsed = PreregBodySchema.safeParse(raw);
        if (!parsed.success) throw new CliError(`new body is not a valid prereg body: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, 2, "USAGE");
        const prompter = prompterFor(ctx, rt, opts.yes === true, out);
        const { amended: next, dossier } = await runAmend(ctx, rt, out, { experimentKey: key, by: typeof opts.by === "string" ? opts.by : ctx.approver, reason: String(opts.reason), newBody: parsed.data }, prompter);
        out.result(next, () => `Amendment #${next.amendments.length} recorded${dossier.required ? " (human-gated)" : ""}. New hash ${next.lock.currentSha256}\nApprovals minted before this amendment no longer verify.`);
      }),
    );

  program
    .command("preflight")
    .description("Run the deterministic launch preflight (read-only)")
    .argument("<key>")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out }) => {
        const report = await svc.preflight(key);
        out.result(report, () => renderPreflight(report));
        if (!report.passed) throw new CliError("preflight failed", 3, "PREFLIGHT_BLOCKED", true);
      }),
    );

  program
    .command("launch")
    .description("Preflight, show the Launch Dossier, GATE 1 (type the flag key), then create/verify and start the experiment")
    .argument("<key>")
    .option("--yes", "mock mode only: auto-type the gate (never allowed against live Flagsmith)")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ rt, out, opts }) => {
        const prompter = prompterFor(ctx, rt, opts.yes === true, out);
        const { dossier, launch } = await runGate1(ctx, rt, out, key, prompter);
        out.result({ dossier, launch }, () => renderLaunchResult(launch));
      }),
    );

  program
    .command("simulate")
    .description("Send demo traffic through the real @flagsmith/nodejs SDK; every identity gets simulated=true")
    .argument("<key>")
    .option("--users <n>", "number of simulated identities", "2000")
    .requiredOption("--effect <spec>", 'true effects, e.g. "complete_secure_checkout:+30%,complete_secure_checkout@refund_requested:+80%"')
    .option("--seed <n>", "PRNG seed (default: next unused)")
    .option("--yes", "mock mode only: auto-type the gate (never allowed against live Flagsmith)")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async (s) => {
        await assertMockRemembers(s, key);
        const view = await s.svc.get(key);
        let effects;
        try {
          effects = parseEffectSpec(String(s.opts.effect), view.prereg.body.primaryMetric.metric.event);
        } catch (e) {
          throw new CliError(`--effect: ${e instanceof Error ? e.message : String(e)}`, 2, "USAGE");
        }
        const users = positiveInt("--users", String(s.opts.users));
        const prompter = prompterFor(ctx, s.rt, s.opts.yes === true, s.out);
        const { approvals } = await simulateApprovals(ctx, s.rt, s.out, key, prompter);
        const result = await s.svc.simulate({
          experimentKey: key,
          users,
          ...(approvals ? { approvals } : {}),
          effects,
          ...(typeof s.opts.seed === "string" ? { seed: Number(s.opts.seed) } : {}),
        });
        s.out.result(result, () => renderSimulation(result));
      }),
    );

  program
    .command("readout")
    .description("Refresh (cooldown-aware), recompute Beta-Binomial stats independently, apply the pre-registered decision")
    .argument("<key>")
    .option("--no-refresh", "do not request results/refresh/; use the latest computed results")
    .option("--no-wait", "do not wait for the refresh to finish")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async (s) => {
        await assertMockRemembers(s, key);
        const record = await s.svc.readout(key, { refresh: s.opts.refresh !== false, waitForFresh: s.opts.wait !== false });
        s.out.result(record, () => renderReadout(record));
      }),
    );

  program
    .command("memo")
    .description("Print the latest grounded memo")
    .argument("<key>")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out }) => {
        const memo = await svc.memo(key);
        out.result(memo, () => [chalk.bold(memo.headline), memo.summary, ...memo.bullets.map((b) => `  - ${b}`), chalk.bold(memo.recommendation), ...memo.caveats.map((c) => chalk.yellow(`  ! ${c}`))].join("\n"));
      }),
    );

  program
    .command("close")
    .description("GATE 2: show the decision, type the variation key to roll out, complete in Flagsmith, write the cleanup patch")
    .argument("<key>")
    .argument("[variation]", "variation key or `control` (default: what the decision allows)")
    .option("--override <reason>", "close against the decision; the reason is logged")
    .option("--yes", "mock mode only: auto-type the gate (never allowed against live Flagsmith)")
    .action(async (key: string, variation: string | undefined, _o, cmd: Command) =>
      withSession(ctx, cmd, async (s) => {
        await assertMockRemembers(s, key);
        const prompter = prompterFor(ctx, s.rt, s.opts.yes === true, s.out);
        // Decide on a fresh look: this respects the refresh cooldown, so it can never hammer Flagsmith.
        const readout = await s.svc.readout(key);
        s.out.say(decisionBanner(readout.decision));
        const chosen = variation ?? defaultCloseKey(readout.decision);
        if (chosen === null) {
          throw new CliError(
            `The decision is ${readout.decision.kind}: nothing is recommended. Name a variation and pass --override "<reason>" to close anyway.`,
            4,
            "DECISION_CONFLICT",
          );
        }
        const { dossier, close } = await runGate2(ctx, s.rt, s.out, key, chosen, typeof s.opts.override === "string" ? s.opts.override : undefined, prompter);
        s.out.result({ decision: dossier.decision, completePayload: dossier.completePayload, close }, () =>
          [
            chalk.green.bold(`Closed. Rolled out "${chosen}" (complete/ ${JSON.stringify(dossier.completePayload)}).`),
            ...(close.notes ?? []).map((n) => chalk.yellow(`! ${n}`)),
            close.cleanup ? renderCleanup(close.cleanup) : chalk.dim("No target repo: no cleanup patch."),
          ].join("\n"),
        );
      }),
    );

  program
    .command("cleanup")
    .description("Regenerate the cleanup patch for a variation (never applies it)")
    .argument("<key>")
    .argument("<variation>")
    .option("--override <reason>", "needed to generate a patch for a variation other than the one rolled out; the reason is logged")
    .action(async (key: string, variation: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out, opts }) => {
        const result = await svc.cleanup(key, variation, typeof opts.override === "string" ? { overrideReason: opts.override } : {});
        out.result(result, () => renderCleanup(result));
      }),
    );

  program
    .command("watch")
    .description("Poll readouts no faster than the cooldown; stop at the first terminal decision and wait for Gate 2 (never auto-closes)")
    .argument("<key>")
    .option("--interval <seconds>", "poll interval (raised to the 300 s cooldown if lower)")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async (s) => {
        await assertMockRemembers(s, key);
        let gaveUp = false;
        const abort = new AbortController();
        const onSigint = (): void => abort.abort();
        process.once("SIGINT", onSigint);
        try {
          for await (const event of s.svc.watch(key, {
            signal: abort.signal,
            ...(typeof s.opts.interval === "string" ? { intervalSeconds: positiveInt("--interval", s.opts.interval) } : {}),
          })) {
            if (event.type === "error" && /repeated readout failures/.test(event.message)) gaveUp = true;
            if (s.out.json) {
              s.out.line(event);
              continue;
            }
            if (event.type === "waiting") s.out.say(chalk.dim(`waiting ${event.seconds}s (${event.reason})`));
            else if (event.type === "error") s.out.say(chalk.red(`error: ${event.message}`));
            else if (event.type === "tick") s.out.say(`${event.readout.at}  ${event.readout.decision.kind}  ${event.readout.decision.rule}  ${event.readout.results.dataLabel}`);
            else {
              s.out.say(renderReadout(event.readout));
              s.out.say(chalk.bold(`\nTerminal decision reached. ExPilot never auto-closes: run \`expilot close ${key}\` to open Gate 2.`));
            }
          }
        } finally {
          process.removeListener("SIGINT", onSigint);
        }
        if (gaveUp) throw new CliError("watch gave up after repeated readout failures", 1, "WATCH_FAILED", true);
      }),
    );

  program
    .command("status")
    .description("List experiments, or show one")
    .argument("[key]")
    .action(async (key: string | undefined, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out }) => {
        if (key === undefined) {
          const views = await svc.list();
          out.result(views, () => renderStatusList(views));
        } else {
          const view = await svc.get(key);
          out.result(view, () => renderStatus(view));
        }
      }),
    );

  const audit = program.command("audit").description("Hash-chained audit log of every action, approval, amendment and Flagsmith call");
  audit
    .command("verify")
    .description("Recompute the hash chain; exits 1 if it is broken")
    .argument("<key>")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out }) => {
        const v = await svc.auditVerify(key);
        out.result(v, () => (v.ok ? chalk.green(`audit chain OK: ${v.count} events`) : chalk.red(`audit chain BROKEN at seq ${v.brokenAtSeq}: ${v.reason}`)));
        if (!v.ok) throw new CliError("audit chain verification failed", 1, "AUDIT_BROKEN", true);
      }),
    );
  audit
    .command("show")
    .description("Print the audit events")
    .argument("<key>")
    .action(async (key: string, _o, cmd: Command) =>
      withSession(ctx, cmd, async ({ svc, out }) => {
        const events = await svc.audit(key);
        out.result(events, () => renderAudit(events));
      }),
    );

  program
    .command("mock")
    .description("Run the bundled mock Flagsmith as a long-lived server so separate commands share it")
    .command("serve")
    .option("--port <n>", "port (default 8765: 8000 is where a real self-hosted Flagsmith listens)", "8765")
    .option("--cooldown <seconds>", "results refresh cooldown", "300")
    .action(async (_o, cmd: Command) => {
      const opts = cmd.optsWithGlobals<Opts>();
      let mock;
      try {
        mock = await startMockFlagsmith({ port: Number(opts.port), cooldownSeconds: Number(opts.cooldown) });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") throw new CliError(`port ${String(opts.port)} is already in use; pick another with --port <n>`, 2, "PORT_IN_USE");
        throw e;
      }
      const out = makeOut(ctx, opts.json === true);
      const env = {
        EXPILOT_FLAGSMITH: "live",
        FLAGSMITH_API_URL: mock.apiUrl,
        FLAGSMITH_EVENTS_URL: mock.eventsApiUrl,
        FLAGSMITH_ORG_API_KEY: mock.orgApiKey,
        FLAGSMITH_ENVIRONMENT_KEY: mock.environmentKey,
        FLAGSMITH_PROJECT_ID: String(mock.projectId),
      };
      out.result({ env }, () => ["Mock Flagsmith is up. Point ExPilot at it:", ...Object.entries(env).map(([k, v]) => `export ${k}=${v}`), "", "Ctrl-C to stop (state is in memory)."].join("\n"));
      await new Promise<void>((resolveStop) => {
        process.once("SIGINT", () => resolveStop());
        process.once("SIGTERM", () => resolveStop());
      });
      await mock.close();
    });

  program
    .command("demo")
    .description("Run the whole loop offline: in-process mock Flagsmith + mock LLM on demo/checkout-app, gates auto-answered and labelled [demo]")
    .option("--scenario <name>", "ship (strong win) or rollback (win with a harmed guardrail)", "ship")
    .option("--users <n>", "simulated identities", "3000")
    .option("--repo <path>", "target repo (default: demo/checkout-app)")
    .action(async (_o, cmd: Command) => {
      const opts = cmd.optsWithGlobals<Opts>();
      const out = makeOut(ctx, opts.json === true);
      const scenario = String(opts.scenario);
      if (scenario !== "ship" && scenario !== "rollback") throw new CliError(`--scenario must be "ship" or "rollback"`, 2, "USAGE");
      const result = await runDemo(ctx, out, {
        scenario: scenario as DemoScenario,
        users: positiveInt("--users", String(opts.users)),
        ...(typeof opts.repo === "string" ? { repo: resolve(ctx.cwd, opts.repo) } : {}),
        ...(typeof opts.experimentsDir === "string" ? { experimentsDir: resolve(ctx.cwd, opts.experimentsDir) } : {}),
      });
      out.result(result, () => chalk.bold(`\nDemo complete: ${result.experimentKey} -> ${result.decision.kind}. Artifacts in ${result.experimentsDir}`));
    });
}
