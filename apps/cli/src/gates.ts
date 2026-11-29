import {
  ApprovalError,
  type AmendDossier,
  type AmendInput,
  type Approval,
  type CloseResult,
  type Decision,
  type GateRequest,
  type LaunchDossier,
  type LaunchResult,
  type CloseDossier,
  type SimulateDossier,
} from "@expilot/contracts";
import type { Runtime } from "@expilot/agent";
import type { Ctx, Prompter } from "./context.js";
import { CliError, type Out } from "./output.js";
import { createDemoPrompter } from "./prompt.js";
import { renderCloseDossier, renderLaunchDossier } from "./render.js";

/**
 * `--yes` exists only against the bundled mock (nothing real can be changed) and is announced loudly.
 * Against live Flagsmith a gate is a human typing at a terminal, nothing else.
 */
export function prompterFor(ctx: Ctx, rt: Runtime, yes: boolean, out: Out): Prompter {
  if (!yes) return ctx.prompter;
  if (rt.config.flagsmith !== "mock") {
    throw new CliError("--yes cannot bypass a human gate against live Flagsmith. Type the confirmation yourself at a terminal.", 2, "YES_REFUSED");
  }
  return createDemoPrompter((line) => out.say(line.replace("[demo]", "[mock --yes]")));
}

export interface Gate1Outcome {
  dossier: LaunchDossier;
  launch: LaunchResult;
}

/** Gate 1: show the launch dossier, require the flag key typed by a human, mint approvals, launch. */
export async function runGate1(ctx: Ctx, rt: Runtime, out: Out, key: string, prompter: Prompter): Promise<Gate1Outcome> {
  const dossier = await rt.services.prepareLaunch(key);
  out.say(renderLaunchDossier(dossier));
  if (dossier.gate === null) {
    const failed = dossier.preflight.checks.filter((c) => c.blocking && c.status === "fail").map((c) => c.id);
    throw new CliError(`Launch refused: blocking preflight checks failed (${failed.join(", ")}).`, 3, "PREFLIGHT_BLOCKED");
  }
  out.say(`\nGATE 1: launching starts real traffic and creates ${dossier.gate.actions.length} Flagsmith objects/actions.`);
  const typed = await prompter.typed({ message: `Type the flag key (${dossier.gate.expectedConfirmation}) to approve the launch:`, expected: dossier.gate.expectedConfirmation, gate: "gate1_launch" });
  const approvals = issue(() => rt.human.issuer.issue({ request: dossier.gate!, typedConfirmation: typed, approvedBy: ctx.approver, channel: "cli" }));
  const launch = await rt.services.launch(key, approvals);
  return { dossier, launch };
}

export interface Gate2Outcome {
  dossier: CloseDossier;
  close: CloseResult;
}

/**
 * Gate 2: show the decision, refuse a contradicting choice unless `--override` is given, require the variation key
 * typed by a human, mint the approval, close.
 */
export async function runGate2(ctx: Ctx, rt: Runtime, out: Out, key: string, chosen: string, override: string | undefined, prompter: Prompter): Promise<Gate2Outcome> {
  const dossier = await rt.services.prepareClose(key, chosen);
  out.say(renderCloseDossier(dossier));
  if (dossier.requiresOverride && (override === undefined || override.trim() === "")) {
    throw new CliError(
      `Refused: choosing "${chosen}" contradicts the decision ${dossier.decision.kind}. ExPilot only closes against the decision with --override "<reason>" (the reason is logged).`,
      4,
      "DECISION_CONFLICT",
    );
  }
  out.say("\nGATE 2: this rolls the chosen variation out to everyone in Flagsmith and ends the experiment.");
  const typed = await prompter.typed({ message: `Type the variation key to roll out (${chosen}):`, expected: chosen, gate: "gate2_close" });
  const approvals = issue(() =>
    rt.human.issuer.issue({
      request: dossier.gate,
      typedConfirmation: typed,
      approvedBy: ctx.approver,
      channel: "cli",
      ...(dossier.requiresOverride && override !== undefined ? { overrideReason: override } : {}),
    }),
  );
  const close = await rt.services.close(key, chosen, approvals);
  return { dossier, close };
}

/** Generic "type the experiment key" gate used by amend-after-launch and live simulate. Returns the minted approvals. */
async function typedGate(ctx: Ctx, rt: Runtime, out: Out, gate: GateRequest, intro: string, prompter: Prompter): Promise<Approval[]> {
  out.say(gate.summary.join("\n"));
  out.say(`\n${intro}`);
  const typed = await prompter.typed({ message: `Type the experiment key (${gate.expectedConfirmation}) to approve:`, expected: gate.expectedConfirmation, gate: gate.gate });
  return issue(() => rt.human.issuer.issue({ request: gate, typedConfirmation: typed, approvedBy: ctx.approver, channel: "cli" }));
}

/** Amend: before launch it is recorded without a gate; after launch or a readout a human must approve it. */
export async function runAmend(ctx: Ctx, rt: Runtime, out: Out, input: Omit<AmendInput, "approvals">, prompter: Prompter): Promise<{ dossier: AmendDossier; amended: Awaited<ReturnType<Runtime["services"]["amend"]>> }> {
  const dossier = await rt.services.prepareAmend(input);
  const approvals = dossier.gate ? await typedGate(ctx, rt, out, dossier.gate, "GATE: you are changing the pre-registered rules while the experiment has data. This is disclosed at Gate 2 and in the memo.", prompter) : undefined;
  const amended = await rt.services.amend({ ...input, ...(approvals ? { approvals } : {}) });
  return { dossier, amended };
}

/** Simulate: free against the mock, a typed gate against live Flagsmith (synthetic traffic in a real environment). */
export async function simulateApprovals(ctx: Ctx, rt: Runtime, out: Out, key: string, prompter: Prompter): Promise<{ dossier: SimulateDossier; approvals: Approval[] | undefined }> {
  const dossier = await rt.services.prepareSimulate(key);
  if (!dossier.gate) return { dossier, approvals: undefined };
  return { dossier, approvals: await typedGate(ctx, rt, out, dossier.gate, "GATE: simulate sends SYNTHETIC traffic into the LIVE environment and cannot be undone.", prompter) };
}

function issue<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ApprovalError) throw new CliError(`Gate not approved: ${e.message}`, 4, "APPROVAL");
    throw e;
  }
}

/** The close target when none was given: what the decision allows without an override. */
export function defaultCloseKey(decision: Decision): string | null {
  return decision.allowedCloseKeys[0] ?? null;
}
