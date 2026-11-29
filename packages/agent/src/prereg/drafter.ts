import {
  PreRegistrationSchema,
  PreregBodySchema,
  PreregDraftSchema,
  PreregInvalidError,
  MIN_IDENTITIES_PER_ARM_FOR_INFERENCE,
  type FeatureValue,
  type LlmMessage,
  type LlmProvider,
  type LlmResponse,
  type OccurrenceMetricDef,
  type PreRegistration,
  type PreregBody,
  type PreregDraft,
  type PreregDrafter,
  type RepoScan,
  type StatsEngine,
} from "@expilot/contracts";
import { hashCanonical } from "../hash.js";
import { completeWithTools, createRepoToolHost } from "../llm/tools.js";
import { DRAFT_SYSTEM_PROMPT, LLM_DRAFT_JSON_SCHEMA, LlmDraftSchema, buildDraftPrompt, type LlmDraft } from "./llmDraft.js";

export interface DrafterOptions {
  /** Observes every model call (for the audit log): purpose, attempt and usage. */
  onLlmCall?: (info: { purpose: string; attempt: number; model: string; usage?: { inputTokens: number; outputTokens: number } }) => void;
  /** Maximum tool-loop turns per attempt. Default 6. */
  maxToolTurns?: number;
}

export interface DraftInput {
  hypothesis: string;
  scan: RepoScan | null;
  now: Date;
  /** Force the experiment (and flag) key instead of the model's proposal. */
  experimentKey?: string;
  /** "demo-small": assumptions sized so a few hundred simulated users can reach a decision (see DEMO_SMALL_PRESET). */
  preset?: "demo-small";
}

/**
 * Demo-sized assumptions: a large effect on a common event and no minimum duration. The sample size is STILL computed
 * from these numbers by the deterministic calculator (121 identities per arm); only the inputs are demo assumptions,
 * and the prereg says so. Never use this for a real experiment: it can only detect a doubling.
 */
export const DEMO_SMALL_PRESET = { baselineRate: 0.15, mde: 1.0, minDurationHours: 0 } as const;

/** Maximum identities per arm is this multiple of the minimum (deterministic, documented in the prereg notes). */
export const MAX_SAMPLE_MULTIPLIER = 2;

function coerceValue(type: "string" | "integer" | "boolean", text: string, what: string, issues: string[]): FeatureValue {
  if (type === "string") return { type, value: text };
  if (type === "integer") {
    if (!/^-?\d+$/.test(text.trim())) {
      issues.push(`${what}: integer value must be digits, got ${JSON.stringify(text)}`);
      return { type, value: 0 };
    }
    return { type, value: Number.parseInt(text.trim(), 10) };
  }
  const t = text.trim().toLowerCase();
  if (t !== "true" && t !== "false") issues.push(`${what}: boolean value must be true or false, got ${JSON.stringify(text)}`);
  return { type, value: t === "true" };
}

function metric(m: LlmDraft["primaryMetric"], issues: string[], where: string): OccurrenceMetricDef {
  if (m.event.startsWith("$")) issues.push(`${where}: event ${JSON.stringify(m.event)} starts with "$"; the SDKs reject such names`);
  return {
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    aggregation: "occurrence",
    direction: m.direction,
    event: m.event,
  };
}

/**
 * Deterministic assembly of a PreregBody from the model's proposal. Anything the model might have said about
 * sample size is not even representable in LlmDraft, so it cannot leak through.
 */
export function assembleBody(
  draft: LlmDraft,
  ctx: { hypothesis: string; experimentKey?: string; sampleSize: StatsEngine["sampleSize"] },
): { body: PreregBody | null; issues: string[] } {
  const issues: string[] = [];
  const key = ctx.experimentKey ?? draft.experimentKey;
  const control = { key: "control" as const, label: draft.controlLabel, value: coerceValue(draft.controlType, draft.controlValue, "control", issues) };
  const variations = draft.variations.map((v) => ({
    key: v.key,
    label: v.label,
    value: coerceValue(v.type, v.value, `variation ${v.key}`, issues),
    weight: v.weightPercent,
  }));
  const primary = metric(draft.primaryMetric, issues, "primaryMetric");
  const guardrails = draft.guardrails.map((g, i) => ({
    metric: metric(g, issues, `guardrails.${i}`),
    expectedDirection: g.direction === "up" ? ("not_decrease" as const) : ("not_increase" as const),
    tolerance: g.tolerance,
  }));

  let plan;
  try {
    plan = ctx.sampleSize({ baselineRate: draft.baselineRate, mde: draft.mde, treatmentArms: variations.length, direction: primary.direction === "down" ? "down" : "up" });
  } catch (e) {
    issues.push(`sample size could not be computed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!plan) return { body: null, issues };

  const minIdentitiesPerArm = Math.max(plan.perArm, MIN_IDENTITIES_PER_ARM_FOR_INFERENCE);
  const candidate = {
    schemaVersion: 1,
    experimentKey: key,
    hypothesis: ctx.hypothesis,
    flagKey: key,
    control,
    variations,
    primaryMetric: { metric: primary, expectedDirection: primary.direction === "up" ? "increase" : "decrease" },
    guardrails,
    baselineRate: draft.baselineRate,
    mde: draft.mde,
    winThreshold: 0.95,
    sampleSize: plan,
    minIdentitiesPerArm,
    maxIdentitiesPerArm: minIdentitiesPerArm * MAX_SAMPLE_MULTIPLIER,
    minDurationHours: draft.minDurationHours,
    stoppingRules: {},
    rolloutPercentage: 100,
    rationale: draft.rationale,
  };
  const parsed = PreregBodySchema.safeParse(candidate);
  if (!parsed.success) {
    for (const i of parsed.error.issues) issues.push(`${i.path.join(".") || "(root)"}: ${i.message}`);
    return { body: null, issues };
  }
  return { body: parsed.data, issues };
}

/** Advisory (non-blocking) notes comparing the draft with what the repo scan found. */
function groundingNotes(body: PreregBody, scan: RepoScan | null): { grounded: string[]; notes: string[] } {
  const notes: string[] = [];
  const events = [body.primaryMetric.metric.event, ...body.guardrails.map((g) => g.metric.event)];
  if (!scan) return { grounded: [], notes: ["No repo scan: metric events could not be checked against existing trackEvent calls."] };
  const tracked = new Set(scan.trackedEvents.map((e) => e.event));
  const grounded = events.filter((e) => tracked.has(e));
  for (const e of events.filter((x) => !tracked.has(x))) {
    notes.push(`Event "${e}" is not tracked in the repo yet: add trackEvent("${e}") before launch (preflight will block otherwise).`);
  }
  const usages = scan.flagUsages.filter((u) => u.flagKey === body.flagKey);
  if (usages.length === 0) notes.push(`Flag "${body.flagKey}" has no call sites in the repo yet.`);
  const literals = new Set(usages.flatMap((u) => u.variationLiterals));
  if (usages.length > 0 && literals.size > 0) {
    for (const k of body.variations.map((v) => v.key)) {
      if (!literals.has(k)) notes.push(`Variation "${k}" is not compared anywhere near the "${body.flagKey}" call sites in code.`);
    }
  }
  return { grounded, notes };
}

function readStructured(res: LlmResponse): unknown {
  if (res.structured !== null && res.structured !== undefined) return res.structured;
  if (res.text) {
    try {
      return JSON.parse(res.text) as unknown;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * LLM proposes (read-only tools + structured output); code decides. Sample size comes ONLY from `stats.sampleSize`.
 * One corrective retry on any schema/validation failure, then PreregInvalidError.
 */
export function createPreregDrafter(llm: LlmProvider, stats: Pick<StatsEngine, "sampleSize">, options: DrafterOptions = {}): PreregDrafter & { draft(input: DraftInput): Promise<PreregDraft> } {
  return {
    async draft(input: DraftInput): Promise<PreregDraft> {
      const host = createRepoToolHost(input.scan?.root ?? null, input.scan);
      const base: LlmMessage[] = [{ role: "user", content: buildDraftPrompt(input.hypothesis, input.scan, input.experimentKey) }];
      let history = base;
      let lastIssues: string[] = [];
      for (let attempt = 1; attempt <= 2; attempt++) {
        const { response, messages } = await completeWithTools(
          llm,
          { purpose: "prereg.draft", system: DRAFT_SYSTEM_PROMPT, messages: history, responseSchema: LLM_DRAFT_JSON_SCHEMA, maxTokens: 4000 },
          host,
          options.maxToolTurns === undefined ? {} : { maxTurns: options.maxToolTurns },
        );
        options.onLlmCall?.({ purpose: "prereg.draft", attempt, model: response.model, ...(response.usage ? { usage: response.usage } : {}) });

        const raw = readStructured(response);
        const parsed = LlmDraftSchema.safeParse(raw);
        if (!parsed.success) {
          lastIssues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
        } else {
          const proposal = input.preset === "demo-small" ? { ...parsed.data, ...DEMO_SMALL_PRESET } : parsed.data;
          const { body, issues } = assembleBody(proposal, {
            hypothesis: input.hypothesis.trim(),
            ...(input.experimentKey ? { experimentKey: input.experimentKey } : {}),
            sampleSize: (i) => stats.sampleSize(i),
          });
          if (body !== null && issues.length === 0) {
            const { grounded, notes } = groundingNotes(body, input.scan);
            const extra = [
              `Sample size is computed deterministically (${body.sampleSize.method}): ${body.sampleSize.perArm} identities per arm; minimum per arm ${body.minIdentitiesPerArm}, maximum ${body.maxIdentitiesPerArm}.`,
            ];
            return PreregDraftSchema.parse({
              body,
              groundedEvents: grounded,
              notes: [
                ...parsed.data.notes,
                ...notes,
                ...extra,
                ...(input.preset === "demo-small"
                  ? [`demo-small preset: baseline ${DEMO_SMALL_PRESET.baselineRate}, MDE ${DEMO_SMALL_PRESET.mde} (a doubling) and no minimum duration are DEMO assumptions so a few hundred simulated users can decide. Not for real experiments.`]
                  : []),
              ],
              source: llm.name === "mock" ? "mock" : "llm",
            });
          }
          lastIssues = issues;
        }
        history = [
          ...messages,
          { role: "assistant", content: typeof raw === "string" ? raw : JSON.stringify(raw ?? null) },
          { role: "user", content: `Your previous proposal was invalid:\n- ${lastIssues.join("\n- ")}\nReturn a corrected proposal as JSON matching the schema.` },
        ];
      }
      throw new PreregInvalidError(lastIssues);
    },
  };
}

/**
 * Hash the body and wrap it as a locked PreRegistration (no amendments). `lock.originalSha256` never changes;
 * `lock.currentSha256` follows amendments.
 */
export function lockPrereg(body: PreregBody, now: Date): PreRegistration {
  const parsed = PreregBodySchema.parse(body);
  const hash = hashCanonical(parsed);
  return PreRegistrationSchema.parse({
    body: parsed,
    lock: { algorithm: "sha256", originalSha256: hash, currentSha256: hash, lockedAt: now.toISOString() },
    amendments: [],
  });
}

/** True when `lock.currentSha256` matches the body (detects silent edits to prereg.json). */
export function verifyPreregLock(prereg: PreRegistration): boolean {
  return hashCanonical(prereg.body) === prereg.lock.currentSha256;
}
