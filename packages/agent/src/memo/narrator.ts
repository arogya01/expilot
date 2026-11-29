import { z } from "zod";
import {
  MemoSchema,
  type Decision,
  type DecisionKind,
  type GroundingValidator,
  type LlmProvider,
  type Memo,
  type MemoNarrator,
  type PreregBody,
  type StatsReport,
} from "@expilot/contracts";
import { memoTexts } from "./grounding.js";
import { KIND_TOKENS, templateMemo } from "./template.js";

export type MemoFallbackReason = "llm_error" | "schema_invalid" | "decision_contradiction" | "ungrounded_numbers";

export interface NarratorOptions {
  /** Called whenever the deterministic template replaced (or would replace) the LLM memo, with the reason and detail. */
  onFallback?: (reason: MemoFallbackReason, detail: string) => void;
  /** Observes the model call (for the audit log). */
  onLlmCall?: (info: { purpose: string; model: string; usage?: { inputTokens: number; outputTokens: number } }) => void;
}

const LlmMemoSchema = z.object({
  headline: z.string().min(1),
  summary: z.string().min(1),
  bullets: z.array(z.string()),
  recommendation: z.string().min(1),
  caveats: z.array(z.string()),
});

export const LLM_MEMO_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "summary", "bullets", "recommendation", "caveats"],
  properties: {
    headline: { type: "string" },
    summary: { type: "string" },
    bullets: { type: "array", items: { type: "string" } },
    recommendation: { type: "string", description: "Must begin with the decision kind exactly as given, e.g. SHIP, ROLL_BACK" },
    caveats: { type: "array", items: { type: "string" } },
  },
};

export const MEMO_SYSTEM_PROMPT = [
  "You write the readout memo for a Flagsmith experiment. The statistics and the decision were computed by deterministic code and are final.",
  "You only narrate them. You never compute, estimate, round differently, or invent numbers, and you never change or soften the decision.",
  "Rules:",
  "- The input is inside <stats>. Quote only numbers that appear in it. Write every number as digits (never spelled out).",
  "- The recommendation must begin with the decision kind exactly as given (SHIP, ROLL_BACK, INVALID, INCONCLUSIVE or KEEP_RUNNING) and must not mention any other decision kind.",
  "- If dataLabel is simulated, say plainly that the data is simulated.",
  "- If peekingWarning is true, warn against deciding on early data.",
  "- Be short and concrete: a one-line headline, a short summary paragraph, 3 to 6 bullets, caveats only when they matter.",
].join("\n");

const KIND_RE = new RegExp(`\\b(${KIND_TOKENS.join("|")})\\b`, "g");

/** Plain-word spellings of the actions, matched case-insensitively. A negated "ship" ("do not ship") is not a claim to ship. */
const WORD_ACTIONS: ReadonlyArray<{ kind: DecisionKind; re: RegExp }> = [
  { kind: "SHIP", re: /(?<!\b(?:not|never|no|without|n't|nor)\s+(?:\w+\s+)?)\bship(?:\s+it)?\b/gi },
  { kind: "ROLL_BACK", re: /\broll[ _-]?back\b/gi },
];

/**
 * The recommendation must BEGIN with the decision kind; no text of the memo (headline, summary, bullets,
 * recommendation, caveats) may name a different decision, in the uppercase tokens or in plain words.
 */
export function decisionContradiction(
  memo: Pick<Memo, "headline" | "recommendation"> & Partial<Pick<Memo, "summary" | "bullets" | "caveats">>,
  decision: Decision,
): string | null {
  if (!memo.recommendation.trimStart().startsWith(decision.kind)) return `recommendation does not begin with ${decision.kind}`;
  const texts = [memo.headline, memo.summary ?? "", ...(memo.bullets ?? []), memo.recommendation, ...(memo.caveats ?? [])];
  for (const text of texts) {
    for (const m of text.matchAll(KIND_RE)) {
      if (m[1] !== decision.kind) return `mentions ${m[1]} but the decision is ${decision.kind}`;
    }
    for (const w of WORD_ACTIONS) {
      if (w.kind !== decision.kind && new RegExp(w.re.source, w.re.flags).test(text)) return `says "${w.kind.toLowerCase().replace("_", " ")}" but the decision is ${decision.kind}`;
    }
  }
  if (decision.kind === "SHIP" && decision.winner && !memo.recommendation.includes(decision.winner)) {
    return `recommendation does not name the winner ${decision.winner}`;
  }
  return null;
}

function readStructured(structured: unknown, text: string | null): unknown {
  if (structured !== null && structured !== undefined) return structured;
  if (text) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The model sees only the computed payload and no tools. Its memo is accepted only if it parses, restates the
 * decision without contradiction, and every number in it is grounded in the payload. Otherwise (and on any
 * error) the deterministic template memo is returned. The memo can never block or alter a decision.
 */
export function createMemoNarrator(llm: LlmProvider, validator: GroundingValidator, options: NarratorOptions = {}): MemoNarrator {
  const fallback = (input: { prereg: PreregBody; report: StatsReport; decision: Decision; now: Date }, reason: MemoFallbackReason, detail: string): Memo => {
    options.onFallback?.(reason, detail);
    return templateMemo(input);
  };
  return {
    async narrate(input): Promise<Memo> {
      const { prereg, report, decision, now } = input;
      const payload = { prereg, report, decision };
      let res;
      try {
        res = await llm.complete({
          purpose: "memo.narrate",
          system: MEMO_SYSTEM_PROMPT,
          messages: [{ role: "user", content: `<stats>${JSON.stringify(payload)}</stats>\nWrite the memo as JSON matching the schema.` }],
          responseSchema: LLM_MEMO_JSON_SCHEMA,
          maxTokens: 2000,
        });
      } catch (e) {
        return fallback(input, "llm_error", e instanceof Error ? e.message : String(e));
      }
      options.onLlmCall?.({ purpose: "memo.narrate", model: res.model, ...(res.usage ? { usage: res.usage } : {}) });

      const parsed = LlmMemoSchema.safeParse(readStructured(res.structured, res.text));
      if (!parsed.success) return fallback(input, "schema_invalid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));

      const contradiction = decisionContradiction(parsed.data, decision);
      if (contradiction) return fallback(input, "decision_contradiction", contradiction);

      const memo = MemoSchema.parse({
        ...parsed.data,
        source: "llm",
        dataLabel: report.dataLabel,
        generatedAt: now.toISOString(),
      });
      const grounding = validator.validate(memo, payload);
      if (!grounding.ok) return fallback(input, "ungrounded_numbers", grounding.ungroundedNumbers.join(", "));

      // Honesty guarantees that do not depend on the model remembering them. The fixed sentences contain no numbers.
      const caveats = [...memo.caveats];
      const all = memoTexts(memo).join("\n");
      if (report.dataLabel === "simulated" && !/simulated/i.test(all)) {
        caveats.push("These results come from simulated traffic (every identity carries the trait simulated=true). They demonstrate the workflow and say nothing about real users.");
      }
      if (decision.peekingWarning && !/peek/i.test(all)) {
        caveats.push("Peeking warning: decisions on early data inflate false positives. Wait for the pre-registered sample and duration.");
      }
      return { ...memo, caveats };
    },
  };
}
