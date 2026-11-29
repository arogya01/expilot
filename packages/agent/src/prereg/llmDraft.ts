import { z } from "zod";
import { MAX_GUARDRAILS, type RepoScan } from "@expilot/contracts";

/**
 * The shape the LLM is asked for. It is deliberately NOT the PreregBody: the model proposes the human-judgement
 * fields only. Everything computed (sample size, per-arm minimum/maximum, expected directions, lock, schema
 * version, hypothesis text, aggregation) is filled in deterministically by the drafter.
 */
const MetricProposal = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  event: z.string().min(1),
  direction: z.enum(["up", "down"]),
});

export const LlmDraftSchema = z.object({
  experimentKey: z.string().min(1),
  controlLabel: z.string().min(1),
  controlType: z.enum(["string", "integer", "boolean"]),
  /** Always text; coerced deterministically according to the type. */
  controlValue: z.string(),
  variations: z
    .array(
      z.object({
        key: z.string().min(1),
        label: z.string().min(1),
        type: z.enum(["string", "integer", "boolean"]),
        value: z.string(),
        /** Percent of experiment traffic. Control gets the remainder. */
        weightPercent: z.number(),
      }),
    )
    .min(1),
  primaryMetric: MetricProposal,
  guardrails: z.array(MetricProposal.extend({ tolerance: z.number() })).max(MAX_GUARDRAILS),
  baselineRate: z.number(),
  mde: z.number(),
  minDurationHours: z.number(),
  rationale: z.string().min(1),
  groundedEvents: z.array(z.string()),
  notes: z.array(z.string()),
});
export type LlmDraft = z.infer<typeof LlmDraftSchema>;

const metricSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description", "event", "direction"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    event: { type: "string", description: "Exact trackEvent() name, case-sensitive, no $ prefix" },
    direction: { type: "string", enum: ["up", "down"], description: "up: higher is better. down: lower is better." },
  },
} as const;

/** JSON Schema sent as the provider's structured-output constraint. Mirrors LlmDraftSchema. */
export const LLM_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "experimentKey",
    "controlLabel",
    "controlType",
    "controlValue",
    "variations",
    "primaryMetric",
    "guardrails",
    "baselineRate",
    "mde",
    "minDurationHours",
    "rationale",
    "groundedEvents",
    "notes",
  ],
  properties: {
    experimentKey: { type: "string", description: "Slug [-a-zA-Z0-9_]+, also the flag key" },
    controlLabel: { type: "string" },
    controlType: { type: "string", enum: ["string", "integer", "boolean"] },
    controlValue: { type: "string", description: "Control value as text (integer: digits; boolean: true or false)" },
    variations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "label", "type", "value", "weightPercent"],
        properties: {
          key: { type: "string", description: 'Slug, never "control"' },
          label: { type: "string" },
          type: { type: "string", enum: ["string", "integer", "boolean"] },
          value: { type: "string" },
          weightPercent: { type: "number", description: "Percent of experiment traffic; all treatments together must stay below 100" },
        },
      },
    },
    primaryMetric: metricSchema,
    guardrails: {
      type: "array",
      description: `At most ${MAX_GUARDRAILS}`,
      items: {
        ...metricSchema,
        required: [...metricSchema.required, "tolerance"],
        properties: { ...metricSchema.properties, tolerance: { type: "number", description: "Relative degradation tolerated, e.g. 0.02 = 2%" } },
      },
    },
    baselineRate: { type: "number", description: "Expected primary-metric occurrence rate under control, strictly between 0 and 1" },
    mde: { type: "number", description: "Relative minimum detectable effect, e.g. 0.1 = +10%" },
    minDurationHours: { type: "number" },
    rationale: { type: "string" },
    groundedEvents: { type: "array", items: { type: "string" }, description: "Existing trackEvent names the metrics are based on" },
    notes: { type: "array", items: { type: "string" }, description: "Assumptions and instrumentation work the human must read before locking" },
  },
};

export const DRAFT_SYSTEM_PROMPT = [
  "You are ExPilot's pre-registration drafter for Flagsmith experiments.",
  "Turn the hypothesis into a pre-registration. You only PROPOSE; a deterministic program computes sample size, locks the document, and a human approves it.",
  "Rules:",
  "- Use the read-only tools to find event names already tracked in the repo, and prefer them for metrics. If no existing event fits, propose a snake_case event name and say in notes that instrumentation must be added.",
  "- Primary and guardrail metrics are occurrence metrics (did the identity do it at least once). direction is up if higher is better, down if lower is better.",
  `- At most ${MAX_GUARDRAILS} guardrails, each with a relative tolerance (0.02 means 2% worse is tolerated). Primary and guardrails must use different events.`,
  "- experimentKey is a slug and doubles as the flag key. Treatment keys are slugs, never 'control'. Treatment weights are percent of experiment traffic and must sum to less than 100; control keeps the remainder.",
  "- Do NOT output sample sizes, power, or thresholds; they are computed elsewhere.",
  "- baselineRate must be a rate strictly between 0 and 1. If the repo gives no evidence, state your assumption in notes.",
  "- Write numbers as digits. Keep notes factual and short.",
].join("\n");

function uniqueEvents(scan: RepoScan): string[] {
  return [...new Set(scan.trackedEvents.map((e) => e.event))];
}

export function buildDraftPrompt(hypothesis: string, scan: RepoScan | null, experimentKey?: string): string {
  const clean = hypothesis.replace(/<\/?hypothesis>/gi, "").trim();
  const lines = [`<hypothesis>${clean}</hypothesis>`];
  if (experimentKey) lines.push(`Use experimentKey ${JSON.stringify(experimentKey)}.`);
  if (scan) {
    lines.push(
      "<repo_scan>",
      JSON.stringify({
        sdks: scan.sdks.map((s) => ({ name: s.name, declared: s.declared })),
        trackedEvents: uniqueEvents(scan),
        flagUsages: scan.flagUsages.map((f) => ({ flagKey: f.flagKey, call: f.call, variationLiterals: f.variationLiterals })),
      }),
      "</repo_scan>",
    );
  } else {
    lines.push("No repo scan is available; propose new event names and flag the instrumentation work in notes.");
  }
  lines.push("Return the pre-registration proposal as JSON matching the schema.");
  return lines.join("\n");
}

/** Lower-case slug of at most `max` characters, cut at a word boundary when one exists past the halfway point (no "..._to_com"). */
export function slugify(text: string, max = 48): string {
  const full = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  let s = full.slice(0, max);
  if (full.length > max && full[max] !== "_") {
    const cut = s.lastIndexOf("_");
    if (cut >= max / 2) s = s.slice(0, cut);
  }
  s = s.replace(/_+$/g, "");
  return s === "" ? "experiment" : s;
}
