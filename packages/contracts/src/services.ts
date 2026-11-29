import type { Approval, GateRequest } from "./approval.js";
import type { AuditEvent, AuditVerification } from "./audit.js";
import type { CleanupResult } from "./cleanup.js";
import type { Memo } from "./llm.js";
import type { AmendmentChange, PreRegistration, PreregBody } from "./prereg.js";
import type { PreflightReport, RepoScan } from "./repo.js";
import type { Effect, Persona, SimulationResult } from "./simulation.js";
import type { ExperimentState, ReadoutRecord } from "./state.js";
import type { Decision } from "./stats.js";

/**
 * ExpilotServices: the single core API the CLI (apps/cli) and the console (apps/console, via Hono) both call.
 * Implemented in @expilot/agent (src/services/). apps/* are thin: parse args / HTTP, call a method, render.
 *
 * Human gates are two-step by design so neither the LLM nor a service can self-approve:
 *   prepare*() returns a dossier + GateRequest  ->  human layer asks/receives typed text  ->
 *   ApprovalIssuer.issue() mints Approvals  ->  launch()/close() receives them and the admin client verifies each.
 * Every method appends to the audit log. Every method works offline with EXPILOT_FLAGSMITH=mock EXPILOT_LLM=mock.
 */

export interface PlanInput {
  hypothesis: string;
  /** Target repo to scan for existing trackEvent names and flag usages. */
  repoPath?: string;
  /** Override the experiment/flag key. Default: slug drafted from the hypothesis. */
  experimentKey?: string;
  /** "demo-small": demo-sized assumptions (121 identities per arm, no minimum duration) so a few hundred simulated users can reach a decision. */
  preset?: "demo-small";
}

export interface PlanResult {
  prereg: PreRegistration;
  scan: RepoScan | null;
  notes: string[];
}

export interface AmendInput {
  experimentKey: string;
  by: string;
  reason: string;
  /** Replacement body; the service diffs it against the locked one to build AmendmentChange[] and re-hashes. */
  newBody: PreregBody;
  /** Gate "gate_amend" approvals (action prereg.amend). REQUIRED once the experiment is launched or has a readout. */
  approvals?: Approval[];
}

export interface AmendDossier {
  /** True once the experiment is launched or has a readout: the rules would change while data exists. */
  required: boolean;
  gate: GateRequest | null;
  changes: AmendmentChange[];
  summary: string[];
}

export interface PlannedStep {
  /** e.g. "create feature checkout_cta_copy". */
  description: string;
  /** Matches an ApprovalAction. */
  action: string;
  /** "will create" | "exists, will reuse". Result of list-then-create inspection (read-only). */
  disposition: "create" | "reuse";
}

export interface LaunchDossier {
  prereg: PreRegistration;
  preflight: PreflightReport;
  plannedSteps: PlannedStep[];
  /** Gate 1: the human must type the flag key. Null when preflight has blocking failures. */
  gate: GateRequest | null;
  /** Human-readable dossier lines (for CLI) the console also renders structurally from the fields above. */
  summary: string[];
}

export interface LaunchResult {
  state: ExperimentState;
  steps: { description: string; disposition: "created" | "reused"; flagsmithId: number | null }[];
}

export interface SimulateInput {
  experimentKey: string;
  users: number;
  effects: Effect[];
  seed?: number;
  personas?: Persona[];
  /** Gate "gate_simulate" approvals (action simulate.live). REQUIRED against live Flagsmith; never needed against the mock. */
  approvals?: Approval[];
}

export interface SimulateDossier {
  /** True when config.flagsmith is "live": synthetic traffic would land in a real environment. */
  required: boolean;
  gate: GateRequest | null;
  summary: string[];
}

export interface ReadoutOptions {
  /** Request results/refresh/ first (default true). Respects the local cooldown tracker and 429. */
  refresh?: boolean;
  /** Wait/poll for as_of to advance after a refresh (default true). */
  waitForFresh?: boolean;
}

export interface CloseDossier {
  readout: ReadoutRecord;
  decision: Decision;
  chosenKey: string;
  /** Chosen key is not in decision.allowedCloseKeys: close needs an override reason. */
  requiresOverride: boolean;
  /** Set when Flagsmith's complete payload can be built (variant option id resolved). */
  completePayload: { rollout_decision: "control" | "variant" | "disable"; rollout_variant?: number };
  gate: GateRequest;
  summary: string[];
}

export interface CloseResult {
  state: ExperimentState;
  cleanup: CleanupResult | null;
  /** Exact git/gh commands to apply the patch. Printed, never executed. */
  nextCommands: string[];
  /** Things the human should know, e.g. that Flagsmith's results are not final yet. */
  notes?: string[];
}

export type WatchEvent =
  | { type: "tick"; readout: ReadoutRecord }
  | { type: "waiting"; reason: "cooldown" | "interval"; seconds: number }
  | { type: "terminal"; decision: Decision; readout: ReadoutRecord }
  | { type: "error"; message: string };

export interface ExperimentView {
  prereg: PreRegistration;
  state: ExperimentState;
  latestReadout: ReadoutRecord | null;
}

export interface ExpilotServices {
  list(): Promise<ExperimentView[]>;
  get(experimentKey: string): Promise<ExperimentView>;

  plan(input: PlanInput): Promise<PlanResult>;
  amend(input: AmendInput): Promise<PreRegistration>;
  /** What an amendment would change and whether it needs a human gate (after launch or after a readout). */
  prepareAmend(input: Omit<AmendInput, "approvals">): Promise<AmendDossier>;

  preflight(experimentKey: string): Promise<PreflightReport>;
  prepareLaunch(experimentKey: string): Promise<LaunchDossier>;
  /** `approvals` = ApprovalIssuer.issue(gate1 request). Idempotent list-then-create, then start/. */
  launch(experimentKey: string, approvals: Approval[]): Promise<LaunchResult>;

  /** Whether `simulate` needs a gate (live Flagsmith only) and the gate request for it. */
  prepareSimulate(experimentKey: string): Promise<SimulateDossier>;
  simulate(input: SimulateInput): Promise<SimulationResult>;

  readout(experimentKey: string, options?: ReadoutOptions): Promise<ReadoutRecord>;

  prepareClose(experimentKey: string, chosenKey: string): Promise<CloseDossier>;
  /** `approvals` = ApprovalIssuer.issue(gate2 request) (+ overrideReason when required). Calls complete/, then generates cleanup. */
  close(experimentKey: string, chosenKey: string, approvals: Approval[]): Promise<CloseResult>;
  /** Cleanup patch only (also run as part of close). Never applies the patch. */
  cleanup(experimentKey: string, chosenKey: string, options?: { overrideReason?: string }): Promise<CleanupResult>;

  /** Polls readout no faster than the cooldown; yields until the first terminal decision, then returns. NEVER completes the experiment. */
  watch(experimentKey: string, options?: { intervalSeconds?: number; signal?: AbortSignal }): AsyncIterable<WatchEvent>;

  memo(experimentKey: string): Promise<Memo>;
  audit(experimentKey: string): Promise<AuditEvent[]>;
  auditVerify(experimentKey: string): Promise<AuditVerification>;
}
