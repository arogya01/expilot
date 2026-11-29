import {
  CONTROL_VARIANT_KEY,
  ApprovalError,
  CooldownError,
  DecisionConflictError,
  ExpilotError,
  FlagsmithApiError,
  PreflightBlockedError,
  PreregLockedError,
  ReadoutRecordSchema,
  SimulationConfigSchema,
  nowIso,
  type Approval,
  type AuditLog,
  type AuditEventType,
  type AuditActor,
  type Clock,
  type CleanupGenerator,
  type CleanupResult,
  type CloseDossier,
  type CloseResult,
  type DecisionEngine,
  type ExperimentState,
  type ExperimentStore,
  type ExperimentView,
  type ExpilotConfig,
  type ExpilotServices,
  type FlagsmithAdmin,
  type FlagsmithResultsObject,
  type GateRequest,
  type LaunchDossier,
  type LaunchResult,
  type LlmProvider,
  type Memo,
  type PlanInput,
  type PlanResult,
  type PlannedStep,
  type PreRegistration,
  type PreflightReport,
  type ReadoutOptions,
  type ReadoutRecord,
  type RepoScan,
  type SimulateInput,
  type SimulationResult,
  type StatsEngine,
  type TrafficSimulator,
  type WatchEvent,
  type AmendInput,
  type AmendDossier,
  type AmendmentChange,
  type SimulateDossier,
} from "@expilot/contracts";
import {
  checkEventsUrl,
  checkWarehouse,
  createFlagsmithAdmin,
  ensureExperimentSetup,
  ensureStarted,
  metricSpecs,
  normalizeResults,
  pollResults,
} from "@expilot/flagsmith";
import { defaultPersonas } from "@expilot/simulator";
import { EARLY_LOOK_DIVISOR, requiredWinProbability, staleDecision } from "@expilot/stats";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ApprovalGuardHandle } from "../approval/approval.js";
import { createMemoNarrator } from "../memo/narrator.js";
import { createGroundingValidator } from "../memo/grounding.js";
import { createPreregDrafter, lockPrereg, verifyPreregLock } from "../prereg/drafter.js";
import { preregAuditProblems } from "../prereg/lockAudit.js";
import { runPreflight } from "../preflight/preflight.js";
import { scanRepo } from "../repo/scan.js";
import { runWatchLoop } from "../watch/loop.js";
import { applyAmendment } from "./amend.js";
import { createApprovalPool } from "./approvalPool.js";

/** Baseline rate assumed for guardrail events in simulated traffic (the prereg only records the primary baseline). */
export const SIM_GUARDRAIL_BASELINE_RATE = 0.05;
const DEFAULT_SIM_SEED_BASE = 1;

export interface ServiceDeps {
  config: ExpilotConfig;
  store: ExperimentStore;
  audit: AuditLog;
  guard: ApprovalGuardHandle;
  clock: Clock;
  llm: LlmProvider;
  stats: StatsEngine;
  decisions: DecisionEngine;
  cleanup: CleanupGenerator;
  simulator: TrafficSimulator;
  /** Local results/refresh/ cooldown (Flagsmith's own is 300 s; the mock can be told a smaller value). */
  cooldownSeconds: number;
  pollIntervalSeconds: number;
  pollTimeoutSeconds: number;
  fetch?: typeof fetch;
}

/** A stored readout younger than this (under the current prereg) may back a gate dossier; older ones are retaken. */
export const READOUT_REUSE_SECONDS = 60;

const SELF_HOSTED_CLOUD_HOSTS = /(^|\.)flagsmith\.com$/;

function isSelfHosted(apiUrl: string | null): boolean {
  if (!apiUrl) return true;
  try {
    return !SELF_HOSTED_CLOUD_HOSTS.test(new URL(apiUrl).hostname);
  } catch {
    return true;
  }
}

/** The one place the core loop lives. CLI and console only render what this returns. */
export function createServices(deps: ServiceDeps): ExpilotServices {
  const { store, audit, guard, clock, config } = deps;

  const log = (experimentKey: string, type: AuditEventType, actor: AuditActor, data: Record<string, unknown>): Promise<unknown> =>
    audit.append({ experimentKey, type, actor, data });

  async function load(key: string): Promise<{ prereg: PreRegistration; state: ExperimentState }> {
    const prereg = await store.readPrereg(key);
    if (!verifyPreregLock(prereg)) {
      throw new PreregLockedError(
        `experiments/${key}/prereg.json no longer matches its lock hash: it was edited outside \`expilot amend\`. Restore the file or record an amendment.`,
      );
    }
    // The lock is self-attesting (body, hash and amendments share one editable file), so it is also checked against the
    // anchored audit chain: a body edit whose hash was recomputed by hand still disagrees with prereg.locked / prereg.amended.
    const verification = await audit.verify(key);
    if (!verification.ok) {
      throw new ExpilotError(
        `the audit trail of "${key}" failed verification (${verification.reason ?? "broken chain"}); refusing to act on an experiment whose record was altered. Run \`expilot audit verify ${key}\`.`,
      );
    }
    const problems = preregAuditProblems(prereg, await audit.read(key));
    if (problems.length > 0) {
      throw new PreregLockedError(
        `experiments/${key}/prereg.json disagrees with the audit log (${problems.join("; ")}): it was edited outside \`expilot amend\`. Restore the file or record an amendment.`,
      );
    }
    return { prereg, state: await store.readState(key) };
  }

  /** The rules are about to change while the experiment is running or has data: that needs a human gate. */
  const amendNeedsGate = (state: ExperimentState): boolean => state.lifecycle !== "locked" || state.lastReadoutAt !== null;

  async function saveState(state: ExperimentState, patch: Partial<ExperimentState>): Promise<ExperimentState> {
    const next = { ...state, ...patch };
    await store.writeState(state.experimentKey, next);
    return next;
  }

  function adminFor(prereg: PreRegistration): FlagsmithAdmin {
    const { apiUrl, orgApiKey, environmentKey, projectId } = config;
    if (!apiUrl || !orgApiKey || !environmentKey || projectId === null) {
      throw new ExpilotError(
        "Flagsmith is not configured: set FLAGSMITH_API_URL, FLAGSMITH_ORG_API_KEY, FLAGSMITH_ENVIRONMENT_KEY and FLAGSMITH_PROJECT_ID (or use EXPILOT_FLAGSMITH=mock).",
      );
    }
    return createFlagsmithAdmin(
      { apiUrl, orgApiKey, environmentKey, projectId },
      {
        experimentKey: prereg.body.experimentKey,
        preregHash: () => prereg.lock.currentSha256,
        guard,
        audit,
        clock,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      },
    );
  }

  async function scanFor(state: ExperimentState): Promise<RepoScan | null> {
    return state.repoRoot ? scanRepo(state.repoRoot) : null;
  }

  async function runPreflightFor(prereg: PreRegistration, state: ExperimentState, admin: FlagsmithAdmin): Promise<PreflightReport> {
    const report = await runPreflight({
      prereg: prereg.body,
      scan: await scanFor(state),
      admin,
      clock,
      knownExperimentId: state.flagsmith?.experimentId ?? null,
      selfHosted: isSelfHosted(config.apiUrl),
    });
    await log(prereg.body.experimentKey, "preflight.run", "system", {
      passed: report.passed,
      checks: report.checks.map((c) => ({ id: c.id, status: c.status, blocking: c.blocking })),
    });
    return report;
  }

  /**
   * The readout a human gate may rely on: taken (cooldown-aware) within the last READOUT_REUSE_SECONDS under the CURRENT
   * pre-registration, otherwise a fresh one. A day-old SHIP readout must not authorise a rollout after a guardrail moved
   * or after an amendment.
   */
  async function currentReadout(experimentKey: string, prereg: PreRegistration): Promise<ReadoutRecord> {
    const latest = await store.latestReadout(experimentKey);
    if (latest && latest.preregHash === prereg.lock.currentSha256 && clock.now().getTime() - Date.parse(latest.at) < READOUT_REUSE_SECONDS * 1000) return latest;
    return services.readout(experimentKey);
  }

  const dataLabelOf = (state: ExperimentState): "live" | "simulated" => (state.simulationRuns.length > 0 ? "simulated" : "live");

  const services: ExpilotServices = {
    async list(): Promise<ExperimentView[]> {
      const views: ExperimentView[] = [];
      for (const key of await store.listKeys()) {
        try {
          views.push(await services.get(key));
        } catch {
          // an unreadable experiment directory must not hide the others
        }
      }
      return views;
    },

    async get(experimentKey: string): Promise<ExperimentView> {
      const prereg = await store.readPrereg(experimentKey);
      const state = await store.readState(experimentKey);
      return { prereg, state, latestReadout: await store.latestReadout(experimentKey) };
    },

    // ---------------------------------------------------------------- plan
    async plan(input: PlanInput): Promise<PlanResult> {
      const hypothesis = input.hypothesis.trim();
      if (hypothesis === "") throw new ExpilotError("plan needs a hypothesis");
      const repoRoot = input.repoPath ? resolve(input.repoPath) : null;
      const scan = repoRoot ? await scanRepo(repoRoot) : null;
      const llmCalls: Record<string, unknown>[] = [];
      const drafter = createPreregDrafter(deps.llm, deps.stats, {
        onLlmCall: (info) => llmCalls.push({ ...info }),
      });
      const now = clock.now();
      const draft = await drafter.draft({ hypothesis, scan, now, ...(input.experimentKey ? { experimentKey: input.experimentKey } : {}), ...(input.preset ? { preset: input.preset } : {}) });
      const key = draft.body.experimentKey;
      if (await store.exists(key)) {
        throw new PreregLockedError(`experiment "${key}" already exists and is locked. Use \`expilot amend ${key}\` to change it, or pick another --key.`);
      }
      const prereg = lockPrereg(draft.body, now);
      await store.writePrereg(key, prereg);
      await store.writeState(key, {
        experimentKey: key,
        lifecycle: "locked",
        repoRoot,
        flagsmith: null,
        launchedAt: null,
        lastRefreshRequestedAt: null,
        lastReadoutAt: null,
        simulationRuns: [],
        closed: null,
      });
      await log(key, "prereg.drafted", "agent", {
        source: draft.source,
        hypothesis,
        groundedEvents: draft.groundedEvents,
        notes: draft.notes,
        repoRoot,
      });
      for (const call of llmCalls) await log(key, "llm.call", "agent", call);
      await log(key, "prereg.locked", "system", {
        sha256: prereg.lock.originalSha256,
        flagKey: prereg.body.flagKey,
        primaryEvent: prereg.body.primaryMetric.metric.event,
        guardrails: prereg.body.guardrails.map((g) => g.metric.event),
        perArm: prereg.body.sampleSize.perArm,
      });
      return { prereg, scan, notes: draft.notes };
    },

    async prepareAmend(input: Omit<AmendInput, "approvals">): Promise<AmendDossier> {
      const { prereg, state } = await load(input.experimentKey);
      if (state.lifecycle === "closed") throw new PreregLockedError(`experiment "${input.experimentKey}" is closed; its pre-registration can no longer be amended`);
      const next = applyAmendment(prereg, { newBody: input.newBody, by: input.by, reason: input.reason, at: clock.now() });
      const changes: AmendmentChange[] = next.amendments[next.amendments.length - 1]?.changes ?? [];
      const required = amendNeedsGate(state);
      const summary = [
        `Amendment to ${input.experimentKey} by ${input.by}: ${input.reason}`,
        ...changes.map((c) => `  ${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`),
        ...(required
          ? [
              state.lastReadoutAt !== null
                ? "The experiment has READOUTS: you are changing the pre-registered rules after seeing data. This is disclosed at Gate 2, in the memo and in the audit log."
                : "The experiment is LAUNCHED: you are changing the pre-registered rules while it runs. This is disclosed at Gate 2, in the memo and in the audit log.",
            ]
          : ["Not launched yet: this amendment is recorded in the audit log but needs no gate."]),
      ];
      const gate: GateRequest | null = required
        ? { gate: "gate_amend", actions: ["prereg.amend"], target: input.experimentKey, preregHash: prereg.lock.currentSha256, expectedConfirmation: input.experimentKey, acceptedConfirmations: [input.experimentKey], summary }
        : null;
      return { required, gate, changes, summary };
    },

    async amend(input: AmendInput): Promise<PreRegistration> {
      const { prereg, state } = await load(input.experimentKey);
      if (state.lifecycle === "closed") throw new PreregLockedError(`experiment "${input.experimentKey}" is closed; its pre-registration can no longer be amended`);
      const required = amendNeedsGate(state);
      let by = input.by;
      let approvedBy: string | null = null;
      if (required) {
        const pool = createApprovalPool(input.approvals ?? [], { gate: "gate_amend", target: input.experimentKey });
        const approval = pool.take("prereg.amend");
        if (approval.typedConfirmation !== input.experimentKey) {
          throw new ApprovalError("confirmation_mismatch", "an amendment after launch must be approved by typing the experiment key");
        }
        guard.consume(approval, { action: "prereg.amend", target: input.experimentKey, preregHash: prereg.lock.currentSha256 }, clock);
        await guard.flush();
        by = approval.approvedBy;
        approvedBy = approval.approvedBy;
      }
      const next = applyAmendment(prereg, { newBody: input.newBody, by, reason: input.reason, at: clock.now() });
      await store.writePrereg(input.experimentKey, next);
      const amendment = next.amendments[next.amendments.length - 1];
      await log(input.experimentKey, "prereg.amended", "human", {
        index: amendment?.index,
        by,
        reason: input.reason,
        changes: amendment?.changes ?? [],
        previousSha256: prereg.lock.currentSha256,
        newSha256: next.lock.currentSha256,
        afterLaunch: state.lifecycle === "launched",
        afterReadout: state.lastReadoutAt !== null,
        gated: required,
        approvedBy,
      });
      return next;
    },

    // ------------------------------------------------------------- launch
    async preflight(experimentKey: string): Promise<PreflightReport> {
      const { prereg, state } = await load(experimentKey);
      return runPreflightFor(prereg, state, adminFor(prereg));
    },

    async prepareLaunch(experimentKey: string): Promise<LaunchDossier> {
      const { prereg, state } = await load(experimentKey);
      if (state.lifecycle === "closed") throw new ExpilotError(`experiment "${experimentKey}" is already closed`);
      const body = prereg.body;
      const admin = adminFor(prereg);
      const preflight = await runPreflightFor(prereg, state, admin);

      // Read-only list-then-create inspection.
      const steps: PlannedStep[] = [];
      const step = (description: string, action: string, exists: boolean): void => {
        steps.push({ description: `${exists ? "reuse" : "create"} ${description}`, action, disposition: exists ? "reuse" : "create" });
      };
      const feature = await admin.findFeature(body.flagKey);
      step(`feature ${body.flagKey}`, "feature.create", feature !== null);
      const options = feature ? await admin.listMvOptions(feature.id) : [];
      for (const v of body.variations) step(`variation ${v.key} (${v.weight}% of experiment traffic)`, "mv_option.create", options.some((o) => o.key === v.key));
      for (const spec of metricSpecs(body)) step(`${spec.role} metric "${spec.name}" (event ${spec.event})`, "metric.create", (await admin.findMetricByName(spec.name)) !== null);
      const existing = await admin.findExperiment(body.flagKey);
      step(`experiment ${body.experimentKey} (primary metric first)`, "experiment.create", existing !== null);
      steps.push({
        description: existing?.status === "running" ? "reuse running experiment (already started)" : "start experiment (traffic begins)",
        action: "experiment.start",
        disposition: existing?.status === "running" ? "reuse" : "create",
      });

      const summary = [
        `Hypothesis: ${body.hypothesis}`,
        `Flag: ${body.flagKey}   control="${valueText(body.control.value.value)}"`,
        ...body.variations.map((v) => `Variation ${v.key}: "${valueText(v.value.value)}" at ${v.weight}% (control ${100 - body.variations.reduce((s, x) => s + x.weight, 0)}%)`),
        `Rollout: ${body.rolloutPercentage}% of identities enter the experiment`,
        `Primary metric: ${body.primaryMetric.metric.name} (${body.primaryMetric.metric.event}, ${body.primaryMetric.metric.direction}); baseline ${(body.baselineRate * 100).toFixed(1)}%, MDE ${(body.mde * 100).toFixed(0)}% relative`,
        ...body.guardrails.map((g) => `Guardrail: ${g.metric.name} (${g.metric.event}, ${g.metric.direction}); tolerance ${(g.tolerance * 100).toFixed(1)}% relative`),
        `Sample: ${body.minIdentitiesPerArm} identities/arm minimum, ${body.maxIdentitiesPerArm} maximum, ${body.minDurationHours}h minimum duration`,
        `Decision rules: SHIP at P(beats control) >= ${body.winThreshold} at the maximum sample (and >= ${requiredWinProbability(body.winThreshold, false)} before it, because repeated looks inflate false positives: with continuous looks the false-ship rate stays near 5%, versus about 14% at a fixed ${body.winThreshold}); with 2+ treatments the winner must also be the best of all arms; never SHIP while a guardrail cannot be assessed (1/${EARLY_LOOK_DIVISOR} of the alpha budget per early look)`,
        `Other rules: ROLL_BACK at guardrail P(harm) >= ${body.stoppingRules.guardrailHarmThreshold} (even early); INVALID if SRM p < ${body.stoppingRules.srmAlpha}; no terminal decision from stale Flagsmith results`,
        `Pre-registration locked: sha256 ${prereg.lock.currentSha256.slice(0, 16)}...${prereg.amendments.length > 0 ? ` (${prereg.amendments.length} amendment(s))` : ""}`,
      ];

      const blocked = preflight.checks.filter((c) => c.blocking && c.status === "fail");
      const gate: GateRequest | null = blocked.length > 0
        ? null
        : {
            gate: "gate1_launch",
            actions: steps.filter((s) => s.disposition === "create").map((s) => s.action as GateRequest["actions"][number]),
            target: experimentKey,
            preregHash: prereg.lock.currentSha256,
            expectedConfirmation: body.flagKey,
            acceptedConfirmations: [body.flagKey],
            summary,
          };
      await log(experimentKey, "gate.presented", "system", {
        gate: "gate1_launch",
        blocked: blocked.map((c) => c.id),
        actions: gate?.actions ?? [],
        preregHash: prereg.lock.currentSha256,
      });
      return { prereg, preflight, plannedSteps: steps, gate, summary };
    },

    async launch(experimentKey: string, approvals: Approval[]): Promise<LaunchResult> {
      const { prereg, state } = await load(experimentKey);
      if (state.lifecycle === "closed") throw new ExpilotError(`experiment "${experimentKey}" is already closed`);
      const pool = createApprovalPool(approvals, { gate: "gate1_launch", target: experimentKey });
      for (const a of approvals) {
        if (a.typedConfirmation !== prereg.body.flagKey) throw new ApprovalError("confirmation_mismatch", "Gate 1 approval was not typed with the flag key");
      }
      const admin = adminFor(prereg);
      const preflight = await runPreflightFor(prereg, state, admin);
      const failed = preflight.checks.filter((c) => c.blocking && c.status === "fail").map((c) => c.id);
      if (failed.length > 0) throw new PreflightBlockedError(failed);

      const first = approvals[0];
      await log(experimentKey, "approval.granted", "human", {
        stage: "received",
        gate: "gate1_launch",
        approvedBy: first?.approvedBy ?? null,
        channel: first?.channel ?? null,
        typedConfirmation: first?.typedConfirmation ?? null,
        actions: approvals.map((a) => a.action),
        preregHash: prereg.lock.currentSha256,
      });

      try {
        const setup = await ensureExperimentSetup(admin, prereg.body, (a) => pool.take(a));
        const started = await ensureStarted(admin, setup.experiment, (a) => pool.take(a));
        const detail = await admin.getExperiment(setup.experiment.id);
        const metricIds: Record<string, number> = {};
        for (const m of setup.metrics) metricIds[m.spec.event] = m.metric.id;
        const nowStr = nowIso(clock);
        const next = await saveState(state, {
          lifecycle: "launched",
          launchedAt: state.launchedAt ?? nowStr,
          flagsmith: {
            featureId: setup.feature.id,
            experimentId: setup.experiment.id,
            mvOptionIds: setup.mvOptionIds,
            metricIds,
            status: detail.status,
            startedAt: detail.started_at ?? (started.experiment?.started_at ?? null),
            endedAt: detail.ended_at ?? null,
          },
        });
        const steps: LaunchResult["steps"] = [
          { description: `feature ${prereg.body.flagKey}`, disposition: setup.created.feature ? "created" : "reused", flagsmithId: setup.feature.id },
          ...prereg.body.variations.map((v) => ({
            description: `variation ${v.key}`,
            disposition: (setup.created.mvOptionKeys.includes(v.key) ? "created" : "reused") as "created" | "reused",
            flagsmithId: setup.mvOptionIds[v.key] ?? null,
          })),
          ...setup.metrics.map((m) => ({ description: `${m.spec.role} metric "${m.spec.name}"`, disposition: (m.created ? "created" : "reused") as "created" | "reused", flagsmithId: m.metric.id })),
          { description: `experiment ${prereg.body.experimentKey}`, disposition: setup.created.experiment ? "created" : "reused", flagsmithId: setup.experiment.id },
          { description: "start experiment", disposition: started.started ? "created" : "reused", flagsmithId: setup.experiment.id },
        ];
        await log(experimentKey, "experiment.launched", "system", {
          featureId: setup.feature.id,
          experimentId: setup.experiment.id,
          status: detail.status,
          steps: steps.map((s) => `${s.disposition}: ${s.description}`),
          unusedApprovals: pool.unused(),
        });
        return { state: next, steps };
      } finally {
        await guard.flush();
      }
    },

    // ----------------------------------------------------------- simulate
    async prepareSimulate(experimentKey: string): Promise<SimulateDossier> {
      const { prereg } = await load(experimentKey);
      const required = config.flagsmith === "live";
      const summary = required
        ? [
            `LIVE Flagsmith environment: simulate would send SYNTHETIC exposures and events (trait simulated=true) into experiment ${experimentKey}.`,
            "Anything real users are doing in this experiment is mixed with the synthetic identities in Flagsmith's own results, and none of it can be removed.",
            "Only do this in a throwaway demo environment. Every later readout is labelled SIMULATED and Gate 2 will refuse to roll out on simulated data without an override.",
          ]
        : ["Mock Flagsmith: synthetic traffic is harmless; no gate needed."];
      const gate: GateRequest | null = required
        ? { gate: "gate_simulate", actions: ["simulate.live"], target: experimentKey, preregHash: prereg.lock.currentSha256, expectedConfirmation: experimentKey, acceptedConfirmations: [experimentKey], summary }
        : null;
      return { required, gate, summary };
    },

    async simulate(input: SimulateInput): Promise<SimulationResult> {
      const { prereg, state } = await load(input.experimentKey);
      if (state.lifecycle !== "launched" || state.flagsmith === null) {
        throw new ExpilotError(`experiment "${input.experimentKey}" is not launched; run \`expilot launch ${input.experimentKey}\` first`);
      }
      const body = prereg.body;
      const { apiUrl, eventsApiUrl, environmentKey, serverKey } = config;
      const sdkKey = environmentKey ?? serverKey;
      if (!apiUrl || !eventsApiUrl || !sdkKey) throw new ExpilotError("simulate needs the API URL, events URL and an environment key in the config");
      // A wrong events URL makes the SDK drop every event after flushEvents() resolves, so refuse before sending anything.
      const eventsCheck = checkEventsUrl(eventsApiUrl);
      if (!eventsCheck.ok) {
        throw new ExpilotError(`FLAGSMITH_EVENTS_URL is wrong, so every simulated event would be dropped: ${eventsCheck.message}`);
      }
      if (config.flagsmith === "live") {
        const pool = createApprovalPool(input.approvals ?? [], { gate: "gate_simulate", target: input.experimentKey });
        const approval = pool.take("simulate.live");
        if (approval.typedConfirmation !== input.experimentKey) {
          throw new ApprovalError("confirmation_mismatch", "simulating into live Flagsmith must be approved by typing the experiment key");
        }
        guard.consume(approval, { action: "simulate.live", target: input.experimentKey, preregHash: prereg.lock.currentSha256 }, clock);
        await guard.flush();
      }

      const primaryEvent = body.primaryMetric.metric.event;
      const events = [primaryEvent, ...body.guardrails.map((g) => g.metric.event)];
      const variationKeys = new Set(body.variations.map((v) => v.key));
      for (const e of input.effects) {
        if (!variationKeys.has(e.variation)) throw new ExpilotError(`effect names unknown variation "${e.variation}"; known: ${[...variationKeys].join(", ")}`);
        if (!events.includes(e.event)) throw new ExpilotError(`effect names event "${e.event}" which is neither the primary nor a guardrail event (${events.join(", ")})`);
      }
      const usedSeeds = new Set(state.simulationRuns.map((r) => r.seed));
      if (input.seed !== undefined && usedSeeds.has(input.seed)) {
        throw new ExpilotError(`seed ${input.seed} was already used for this experiment; identities are derived from the seed, so reusing it would not add new identities`);
      }
      const seed = input.seed ?? DEFAULT_SIM_SEED_BASE + state.simulationRuns.length;
      const baselineRates: Record<string, number> = { [primaryEvent]: body.baselineRate };
      for (const g of body.guardrails) baselineRates[g.metric.event] = SIM_GUARDRAIL_BASELINE_RATE;

      const simConfig = SimulationConfigSchema.parse({
        experimentKey: input.experimentKey,
        users: input.users,
        seed,
        baselineRates,
        effects: input.effects,
        personas: input.personas ?? defaultPersonas(),
        events,
      });
      const admin = adminFor(prereg);
      // A live server reports total_events_received: null until the first event arrives (live-verified), so a present connection
      // with a null count means zero events; only a missing connection is unverifiable.
      const eventsReceived = async (): Promise<number | null> => {
        const connection = (await checkWarehouse(admin)).connection;
        return connection === null ? null : (connection.total_events_received ?? 0);
      };
      const eventsBefore = await eventsReceived();
      // Taint first: even a failed run may have delivered events, and honesty beats convenience.
      const withRun = await saveState(state, { simulationRuns: [...state.simulationRuns, { at: nowIso(clock), users: input.users, seed }] });
      const result = await deps.simulator.run(simConfig, { apiUrl, eventsApiUrl, environmentKey: sdkKey });

      // flushEvents() resolving is not delivery (the SDK also resolves after dropping a batch): ask the server what it stored.
      const expectedAtLeast = Object.values(result.exposedByVariant).reduce((x, n) => x + n, 0) + Object.values(result.conversionsByVariantAndEvent).reduce((x, row) => x + Object.values(row).reduce((y, n) => y + n, 0), 0);
      let eventsAfter = await eventsReceived();
      for (let attempt = 0; attempt < 5 && eventsBefore !== null && eventsAfter !== null && eventsAfter - eventsBefore < expectedAtLeast; attempt += 1) {
        await clock.sleep(1000);
        eventsAfter = await eventsReceived();
      }
      const verified = eventsBefore === null || eventsAfter === null ? null : eventsAfter - eventsBefore >= expectedAtLeast;
      const checked: SimulationResult = { ...result, delivery: { verified, eventsBefore, eventsAfter, expectedAtLeast } };
      await log(input.experimentKey, "simulation.run", "system", {
        users: input.users,
        seed,
        effects: input.effects,
        baselineRates,
        exposedByVariant: result.exposedByVariant,
        notExposed: result.notExposed,
        conversionsByVariantAndEvent: result.conversionsByVariantAndEvent,
        flushCompleted: result.flushed,
        delivery: checked.delivery,
        simulated: true,
        runs: withRun.simulationRuns.length,
        live: config.flagsmith === "live",
      });
      if (verified === false) {
        throw new ExpilotError(
          `simulated events were NOT delivered: the server stored ${(eventsAfter ?? 0) - (eventsBefore ?? 0)} of at least ${expectedAtLeast} events although the SDK flush completed. Check FLAGSMITH_EVENTS_URL (must end in /api/), the environment key and that the warehouse connection is the Flagsmith-database mode. The run is still recorded as simulated.`,
        );
      }
      return checked;
    },

    // ------------------------------------------------------------ readout
    async readout(experimentKey: string, options: ReadoutOptions = {}): Promise<ReadoutRecord> {
      const { prereg, state } = await load(experimentKey);
      if (state.flagsmith === null) throw new ExpilotError(`experiment "${experimentKey}" is not launched; there are no results to read`);
      const flagsmith = state.flagsmith;
      const body = prereg.body;
      const admin = adminFor(prereg);
      const wantRefresh = options.refresh ?? true;
      const wait = options.waitForFresh ?? true;
      const closed = state.lifecycle === "closed";
      let current = state;
      let refresh: ReadoutRecord["refresh"] = "not_requested";
      let remaining: number | null = null;
      let requestedAt: string | null = null;

      // After close, results only become final through a refresh that runs AFTER completion. If they already are final there is
      // nothing to ask for; otherwise a readout is allowed to request that final refresh (cooldown permitting).
      const alreadyFinal = closed ? ((await admin.getResults(flagsmith.experimentId)).results?.is_final ?? false) : false;

      if (wantRefresh && !alreadyFinal) {
        const last = state.lastRefreshRequestedAt === null ? null : Date.parse(state.lastRefreshRequestedAt);
        const sinceLast = last === null || Number.isNaN(last) ? Infinity : (clock.now().getTime() - last) / 1000;
        if (sinceLast < deps.cooldownSeconds) {
          refresh = "skipped_cooldown";
          remaining = Math.ceil(deps.cooldownSeconds - sinceLast);
        } else {
          try {
            const r = await admin.refreshResults(flagsmith.experimentId);
            refresh = "requested";
            requestedAt = r.requestedAt;
            current = await saveState(current, { lastRefreshRequestedAt: r.requestedAt });
          } catch (e) {
            if (!(e instanceof CooldownError)) throw e;
            refresh = "skipped_cooldown";
            remaining = e.retryAfterSeconds;
            const anchor = new Date(clock.now().getTime() - (deps.cooldownSeconds - e.retryAfterSeconds) * 1000).toISOString();
            current = await saveState(current, { lastRefreshRequestedAt: anchor });
          }
        }
      }

      let results: FlagsmithResultsObject;
      if (refresh === "requested" && wait && requestedAt !== null) {
        results = await pollResults(admin, flagsmith.experimentId, {
          requestedAt,
          clock,
          intervalSeconds: deps.pollIntervalSeconds,
          timeoutSeconds: deps.pollTimeoutSeconds,
        });
      } else {
        const got = (await admin.getResults(flagsmith.experimentId)).results;
        if (!got || !got.payload) {
          throw new ExpilotError(
            refresh === "skipped_cooldown"
              ? `no results have been computed yet and the refresh cooldown has ${remaining}s left`
              : "Flagsmith has not computed results yet; run a readout with a refresh",
          );
        }
        results = got;
      }

      const detail = await admin.getExperiment(flagsmith.experimentId);
      const now = clock.now();
      const normalized = normalizeResults({
        experimentKey,
        experiment: detail,
        results,
        prereg: body,
        dataLabel: dataLabelOf(current),
        fetchedAt: now.toISOString(),
      });
      const report = deps.stats.computeReport({
        prereg: body,
        results: normalized,
        startedAt: detail.started_at ?? flagsmith.startedAt,
        now,
      });
      let decision = deps.decisions.decide(body, report, now);

      // Stale data never yields a terminal decision: the payload is older than a refresh we (or Flagsmith) already
      // requested, which happens when a refresh failed or timed out and the retry then hit the cooldown.
      // (A closed experiment's decision is moot: its readout only exists to freeze the final results.)
      const staleReasons = closed ? [] : staleResultReasons(results, now, deps.cooldownSeconds);
      if (staleReasons.length > 0) decision = staleDecision(report, now, staleReasons);

      const llmCalls: Record<string, unknown>[] = [];
      const fallbacks: Record<string, unknown>[] = [];
      const narrator = createMemoNarrator(deps.llm, createGroundingValidator(), {
        onLlmCall: (info) => llmCalls.push({ ...info }),
        onFallback: (reason, detailText) => fallbacks.push({ reason, detail: detailText }),
      });
      const narrated = await narrator.narrate({ prereg: body, report, decision, now });
      // Deterministic disclosure appended AFTER grounding (paths only, no numbers): the memo must never hide that the rules moved.
      const disclosure = amendmentDisclosure(prereg, current);
      const memo = disclosure.length > 0 ? { ...narrated, caveats: [...narrated.caveats, ...disclosure] } : narrated;

      const record = ReadoutRecordSchema.parse({
        at: now.toISOString(),
        preregHash: prereg.lock.currentSha256,
        results: normalized,
        report,
        decision,
        memo,
        refresh,
        cooldownRemainingSeconds: remaining,
      });
      await store.saveReadout(experimentKey, record);
      await saveState(current, { lastReadoutAt: record.at });

      await log(experimentKey, "readout.computed", "system", {
        refresh,
        cooldownRemainingSeconds: remaining,
        asOf: normalized.asOf,
        isFinal: normalized.isFinal,
        dataLabel: normalized.dataLabel,
        identitiesByArm: normalized.identitiesByArm,
        srm: { evaluated: report.srm.evaluated, pValue: report.srm.pValue, flagged: report.srm.flagged },
        inferenceVisible: report.primary.inference.visible,
        crossCheck: report.crossCheck.status,
        flagsmithSrmPValue: normalized.flagsmithSrmPValue,
        preregHash: prereg.lock.currentSha256,
        stale: staleReasons.length > 0,
      });
      for (const call of llmCalls) await log(experimentKey, "llm.call", "agent", call);
      await log(experimentKey, "decision.made", "system", {
        kind: decision.kind,
        rule: decision.rule,
        winner: decision.winner,
        allowedCloseKeys: decision.allowedCloseKeys,
        reasons: decision.reasons,
        peekingWarning: decision.peekingWarning,
        dataLabel: decision.dataLabel,
        preregHash: prereg.lock.currentSha256,
      });
      await log(experimentKey, "memo.generated", "agent", { source: memo.source, dataLabel: memo.dataLabel, fallbacks });
      return record;
    },

    // -------------------------------------------------------------- close
    async prepareClose(experimentKey: string, chosenKey: string): Promise<CloseDossier> {
      const { prereg, state } = await load(experimentKey);
      if (state.flagsmith === null) throw new ExpilotError(`experiment "${experimentKey}" is not launched`);
      if (state.lifecycle === "closed") throw new ExpilotError(`experiment "${experimentKey}" is already closed (rolled out "${state.closed?.chosenKey ?? "?"}")`);
      const body = prereg.body;
      const known = [CONTROL_VARIANT_KEY, ...body.variations.map((v) => v.key)];
      if (!known.includes(chosenKey)) throw new ExpilotError(`"${chosenKey}" is not a variation of this experiment; choose one of: ${known.join(", ")}`);
      const payload = completePayload(state, chosenKey);

      const readout = await currentReadout(experimentKey, prereg);
      const decision = readout.decision;
      const simulatedLive = config.flagsmith === "live" && decision.dataLabel === "simulated";
      const requiresOverride = !decision.allowedCloseKeys.includes(chosenKey) || simulatedLive;
      const recommended = decision.allowedCloseKeys[0] ?? CONTROL_VARIANT_KEY;
      const summary = [
        `Decision: ${decision.kind} (rule ${decision.rule})${decision.winner ? ` -> ${decision.winner}` : ""}`,
        ...decision.reasons.map((r) => `  - ${r}`),
        `Readout taken ${readout.at}; Flagsmith data as of ${readout.results.asOf ?? "unknown"}.`,
        ...(decision.peekingWarning ? ["Peeking warning: this is an early look; the pre-registered sample/duration is not complete."] : []),
        ...(decision.dataLabel === "simulated" ? ["Data label: SIMULATED traffic. Results demonstrate the workflow, not real users."] : []),
        ...amendmentLines(prereg, state),
        `You chose: ${chosenKey}  (complete/ payload ${JSON.stringify(payload)})`,
        simulatedLive
          ? "This is LIVE Flagsmith and the data is SIMULATED: rolling out on synthetic traffic needs an override reason, which will be logged."
          : requiresOverride
            ? `This contradicts the decision (allowed without override: ${decision.allowedCloseKeys.length === 0 ? "none" : decision.allowedCloseKeys.join(", ")}). An override reason is required and will be logged.`
            : "This matches the decision.",
        `Pre-registration: sha256 ${prereg.lock.currentSha256.slice(0, 16)}...`,
      ];
      const gate: GateRequest = {
        gate: "gate2_close",
        actions: ["experiment.complete"],
        target: experimentKey,
        preregHash: prereg.lock.currentSha256,
        expectedConfirmation: recommended,
        acceptedConfirmations: [chosenKey],
        summary,
      };
      await log(experimentKey, "gate.presented", "system", {
        gate: "gate2_close",
        chosenKey,
        decisionKind: decision.kind,
        requiresOverride,
        payload,
        preregHash: prereg.lock.currentSha256,
        readoutAt: readout.at,
        amendments: prereg.amendments.length,
      });
      return { readout, decision, chosenKey, requiresOverride, completePayload: payload, gate, summary };
    },

    async close(experimentKey: string, chosenKey: string, approvals: Approval[]): Promise<CloseResult> {
      const { prereg, state } = await load(experimentKey);
      if (state.flagsmith === null) throw new ExpilotError(`experiment "${experimentKey}" is not launched`);
      if (state.lifecycle === "closed") throw new ExpilotError(`experiment "${experimentKey}" is already closed`);
      const body = prereg.body;
      if (![CONTROL_VARIANT_KEY, ...body.variations.map((v) => v.key)].includes(chosenKey)) {
        throw new ExpilotError(`"${chosenKey}" is not a variation of this experiment`);
      }
      const pool = createApprovalPool(approvals, { gate: "gate2_close", target: experimentKey });
      for (const a of approvals) {
        if (a.typedConfirmation !== chosenKey) {
          throw new ApprovalError("confirmation_mismatch", `the human typed "${a.typedConfirmation}" but the close is for "${chosenKey}"`);
        }
      }
      // Decide against CURRENT data under the CURRENT rules, never a stale stored readout.
      const readout = await currentReadout(experimentKey, prereg);
      if (readout.preregHash !== undefined && readout.preregHash !== prereg.lock.currentSha256) {
        throw new ExpilotError("the readout was computed under a different pre-registration than the current one; take a fresh readout");
      }
      const decision = readout.decision;
      const overrideReason = approvals.find((a) => a.overrideReason !== undefined)?.overrideReason ?? null;
      const simulatedLive = config.flagsmith === "live" && decision.dataLabel === "simulated";
      if (!decision.allowedCloseKeys.includes(chosenKey) || simulatedLive) {
        if (overrideReason === null) {
          throw new DecisionConflictError(
            simulatedLive && decision.allowedCloseKeys.includes(chosenKey)
              ? `the data behind ${decision.kind} is SIMULATED and this is live Flagsmith; rolling out needs an override reason, which will be logged.`
              : `"${chosenKey}" contradicts the decision ${decision.kind}${decision.allowedCloseKeys.length ? ` (allowed: ${decision.allowedCloseKeys.join(", ")})` : ""}. Re-run with an override reason to proceed; it will be logged.`,
          );
        }
        await log(experimentKey, "override.used", "human", {
          chosenKey,
          decisionKind: decision.kind,
          rule: decision.rule,
          allowedCloseKeys: decision.allowedCloseKeys,
          reason: overrideReason,
          dataLabel: decision.dataLabel,
          simulatedLive,
        });
      }
      const payload = completePayload(state, chosenKey);
      const first = approvals[0];
      await log(experimentKey, "approval.granted", "human", {
        stage: "received",
        gate: "gate2_close",
        approvedBy: first?.approvedBy ?? null,
        channel: first?.channel ?? null,
        typedConfirmation: first?.typedConfirmation ?? null,
        overrideReason,
        preregHash: prereg.lock.currentSha256,
        readoutAt: readout.at,
        decisionKind: decision.kind,
      });

      const admin = adminFor(prereg);
      let after: ExperimentState;
      let finalRefresh: "requested" | "skipped";
      let cooldownLeft = 0;
      try {
        const done = await admin.completeExperiment(state.flagsmith.experimentId, payload, pool.take("experiment.complete"));
        after = await saveState(state, {
          lifecycle: "closed",
          flagsmith: { ...state.flagsmith, status: done.status, endedAt: done.ended_at ?? nowIso(clock) },
          closed: { at: nowIso(clock), chosenKey, decisionKind: decision.kind, overrideReason },
        });
        // Results become final only after a refresh that runs after completion. Best effort, cooldown-aware.
        finalRefresh = "skipped";
        const last = after.lastRefreshRequestedAt === null ? null : Date.parse(after.lastRefreshRequestedAt);
        const since = last === null || Number.isNaN(last) ? Infinity : (clock.now().getTime() - last) / 1000;
        if (since >= deps.cooldownSeconds) {
          try {
            const r = await admin.refreshResults(state.flagsmith.experimentId);
            after = await saveState(after, { lastRefreshRequestedAt: r.requestedAt });
            finalRefresh = "requested";
          } catch (e) {
            if (!(e instanceof CooldownError || e instanceof FlagsmithApiError)) throw e;
          }
        } else {
          cooldownLeft = Math.ceil(deps.cooldownSeconds - since);
        }
      } finally {
        await guard.flush();
      }
      await log(experimentKey, "experiment.closed", "system", {
        chosenKey,
        decisionKind: decision.kind,
        rolloutDecision: payload.rollout_decision,
        rolloutVariant: payload.rollout_variant ?? null,
        overrideReason,
        finalResultsRefresh: finalRefresh,
      });

      let cleanup: CleanupResult | null = null;
      if (after.repoRoot !== null) cleanup = await services.cleanup(experimentKey, chosenKey);
      const notes =
        finalRefresh === "requested"
          ? ["A final results refresh was requested after completion; run `expilot readout` to read the frozen results."]
          : [
              `Flagsmith's results are NOT final yet: results become final only after a refresh that runs after completion, and the refresh cooldown has ${cooldownLeft}s left. Run \`expilot readout ${experimentKey}\` after that to freeze them.`,
            ];
      return { state: after, cleanup, nextCommands: cleanup?.applyCommands ?? [], notes };
    },

    async cleanup(experimentKey: string, chosenKey: string, options: { overrideReason?: string } = {}): Promise<CleanupResult> {
      const { prereg, state } = await load(experimentKey);
      if (state.repoRoot === null) throw new ExpilotError(`experiment "${experimentKey}" has no target repo; run plan with --repo to enable cleanup`);
      if (state.closed && state.closed.chosenKey !== chosenKey) {
        const reason = options.overrideReason?.trim() ?? "";
        if (reason === "") {
          throw new DecisionConflictError(
            `"${experimentKey}" was closed with "${state.closed.chosenKey}" rolled out in Flagsmith; a cleanup patch for "${chosenKey}" would make the code disagree with production. Pass an override reason to generate it anyway (logged).`,
          );
        }
        await log(experimentKey, "override.used", "human", { action: "cleanup", chosenKey, rolledOut: state.closed.chosenKey, reason });
      }
      const outDir = store.pathFor(experimentKey);
      const result = await deps.cleanup.generate({ prereg: prereg.body, repoRoot: state.repoRoot, chosenKey, outDir });
      await writeFile(store.pathFor(experimentKey, "cleanup.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
      await log(experimentKey, "cleanup.generated", "system", {
        chosenKey,
        patchPath: result.patchPath,
        files: result.files.map((f) => ({ path: f.path, callSitesCollapsed: f.callSitesCollapsed, deadBranchesRemoved: f.deadBranchesRemoved })),
        gitApplyCheck: result.validation.gitApplyCheck.ok,
        typecheck: result.validation.typecheck,
        warnings: result.warnings,
      });
      return result;
    },

    // -------------------------------------------------------------- watch
    async *watch(experimentKey: string, options?: { intervalSeconds?: number; signal?: AbortSignal }): AsyncGenerator<WatchEvent, void, undefined> {
      // Configuration problems fail fast; only transient readout errors are retried by the loop.
      const { state } = await load(experimentKey);
      if (state.lifecycle !== "launched" || state.flagsmith === null) {
        throw new ExpilotError(
          state.lifecycle === "closed" ? `experiment "${experimentKey}" is already closed; there is nothing to watch` : `experiment "${experimentKey}" is not launched; run \`expilot launch ${experimentKey}\` first`,
        );
      }
      const loop = runWatchLoop({
        readout: () => services.readout(experimentKey),
        clock,
        ...(options?.intervalSeconds !== undefined ? { intervalSeconds: options.intervalSeconds } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      for await (const event of loop) {
        if (event.type === "tick") {
          await log(experimentKey, "watch.tick", "agent", {
            decision: event.readout.decision.kind,
            rule: event.readout.decision.rule,
            refresh: event.readout.refresh,
            terminal: event.readout.decision.terminal,
          });
        }
        yield event;
      }
    },

    async memo(experimentKey: string): Promise<Memo> {
      const readout = await store.latestReadout(experimentKey);
      if (!readout) throw new ExpilotError(`experiment "${experimentKey}" has no readout yet`);
      return readout.memo;
    },

    async audit(experimentKey: string) {
      if (!(await store.exists(experimentKey))) throw new ExpilotError(`experiment "${experimentKey}" does not exist`);
      return audit.read(experimentKey);
    },
    async auditVerify(experimentKey: string) {
      if (!(await store.exists(experimentKey))) throw new ExpilotError(`experiment "${experimentKey}" does not exist`);
      return audit.verify(experimentKey);
    },
  };
  return services;
}

/** Gate 2 disclosure: every amendment, whether it came after launch, and what it changed (paths with before/after). */
function amendmentLines(prereg: PreRegistration, state: ExperimentState): string[] {
  if (prereg.amendments.length === 0) return [];
  const launched = state.launchedAt === null ? Number.NaN : Date.parse(state.launchedAt);
  return [
    `AMENDMENTS (${prereg.amendments.length}): the pre-registered rules were changed after locking. The decision above applies the AMENDED rules.`,
    ...prereg.amendments.flatMap((a) => [
      `  #${a.index} by ${a.by} at ${a.at} (${!Number.isNaN(launched) && Date.parse(a.at) >= launched ? "AFTER launch" : "before launch"}): ${a.reason}`,
      ...a.changes.map((c) => `      ${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`),
    ]),
  ];
}

/** A payload older than this (in cooldown windows) is stale even with no refresh pending. */
const STALE_AFTER_COOLDOWNS = 4;
/** ...but never fresher than this, so a tiny test/demo cooldown does not make everything stale. */
export const MIN_STALE_AGE_SECONDS = 1200;

/**
 * Reasons the Flagsmith payload cannot be trusted as current. `as_of` is Flagsmith's own timestamp of the data;
 * `refresh_requested_at` is when the newest refresh was asked for. as_of < refresh_requested_at means that refresh did
 * not (yet) produce data. Only for a RUNNING experiment (a completed one pins as_of to ended_at).
 */
export function staleResultReasons(results: FlagsmithResultsObject, now: Date, cooldownSeconds: number): string[] {
  const asOf = results.as_of ? Date.parse(results.as_of) : Number.NaN;
  const reasons: string[] = [];
  // Server timestamps only: comparing with our own clock would let skew fake (or hide) a stale payload.
  const pending = results.refresh_requested_at ? Date.parse(results.refresh_requested_at) : Number.NaN;
  if (Number.isNaN(asOf)) return ["Flagsmith reports no as_of time for these results."];
  if (!Number.isNaN(pending) && asOf < pending) {
    reasons.push(`Flagsmith's data is as of ${results.as_of}, older than the refresh requested at ${new Date(pending).toISOString()} (that refresh failed, timed out or is still running).`);
  }
  const ageSeconds = (now.getTime() - asOf) / 1000;
  const maxAge = Math.max(STALE_AFTER_COOLDOWNS * cooldownSeconds, MIN_STALE_AGE_SECONDS);
  if (ageSeconds > maxAge) {
    reasons.push(`Flagsmith's data is as of ${results.as_of}, more than ${Math.round(maxAge / 60)} minutes old.`);
  }
  return reasons;
}

/** Disclosure lines for amendments recorded after launch (paths only: the memo's numbers stay grounded). Empty when none. */
export function amendmentDisclosure(prereg: PreRegistration, state: ExperimentState): string[] {
  const launched = state.launchedAt === null ? Number.NaN : Date.parse(state.launchedAt);
  const late = prereg.amendments.filter((a) => !Number.isNaN(launched) && Date.parse(a.at) >= launched);
  if (late.length === 0) return [];
  const paths = [...new Set(late.flatMap((a) => a.changes.map((c) => c.path)))];
  return [
    `The pre-registration was amended after launch (${late.length} amendment${late.length === 1 ? "" : "s"}; fields changed: ${paths.join(", ")}). The decision applies the AMENDED rules. See the audit log for who changed what and why.`,
  ];
}

function valueText(v: string | number | boolean): string {
  return String(v);
}

/** complete/ payload: control, or the MV option INTEGER id (never the key). */
function completePayload(state: ExperimentState, chosenKey: string): CloseDossier["completePayload"] {
  if (chosenKey === CONTROL_VARIANT_KEY) return { rollout_decision: "control" };
  const id = state.flagsmith?.mvOptionIds[chosenKey];
  if (id === undefined) throw new ExpilotError(`no Flagsmith option id is recorded for variation "${chosenKey}"`);
  return { rollout_decision: "variant", rollout_variant: id };
}
