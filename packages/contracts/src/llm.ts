import { z } from "zod";
import type { Decision, StatsReport } from "./stats.js";
import type { PreregBody, PreregDraft } from "./prereg.js";
import type { RepoScan } from "./repo.js";

/**
 * LLM layer contracts. SAFETY: the model may only be offered tools whose `kind` is "read" or "propose".
 * There is no "mutate" kind: mutations require an Approval minted by the human-facing layer.
 */

export const LlmMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  /** Plain text, or the JSON-serialised tool result for role=user tool-result turns. */
  content: z.string(),
  /** Set on an assistant turn that requested a tool. */
  toolUse: z.strictObject({ id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) }).optional(),
  /** Set on a user turn that answers a tool request. */
  toolResultFor: z.string().optional(),
});
export type LlmMessage = z.infer<typeof LlmMessageSchema>;

export interface LlmToolDef {
  name: string;
  description: string;
  /** read: pure inspection (repo grep, read file, read stats). propose: returns a proposal object, applies nothing. */
  kind: "read" | "propose";
  /** JSON Schema (draft 2020-12 subset) for the tool input. */
  inputSchema: Record<string, unknown>;
}

export interface LlmRequest {
  /** Label recorded in the audit log, e.g. "prereg.draft" or "memo.narrate". */
  purpose: string;
  system?: string;
  messages: LlmMessage[];
  tools?: LlmToolDef[];
  /** When set, the provider must return `structured` conforming to this JSON Schema. */
  responseSchema?: Record<string, unknown>;
  maxTokens?: number;
  /** Mock provider ignores; Anthropic default 0. */
  temperature?: number;
}

export interface LlmResponse {
  /** Free text, if any. */
  text: string | null;
  /** Parsed structured output when responseSchema was set (still UNTRUSTED: callers re-validate with zod). */
  structured: unknown | null;
  /** Tool requests, in order. The agent executes read/propose handlers and loops. */
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "other";
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface LlmProvider {
  /** "anthropic" | "mock" */
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

// ---------------------------------------------------------------------------
// Memo and grounding
// ---------------------------------------------------------------------------

export const MemoSchema = z.strictObject({
  headline: z.string().min(1),
  summary: z.string().min(1),
  bullets: z.array(z.string()),
  /** Restates the Decision. Never contradicts it. */
  recommendation: z.string().min(1),
  caveats: z.array(z.string()),
  /** "template" when the grounding validator rejected the LLM memo (or LLM is off). */
  source: z.enum(["llm", "template"]),
  /** Always carried so a simulated readout can never read as real. */
  dataLabel: z.enum(["live", "simulated"]),
  generatedAt: z.string(),
});
export type Memo = z.infer<typeof MemoSchema>;

export interface GroundingResult {
  ok: boolean;
  /** Numbers found in the memo that are absent from the stats payload (after normalising %, rounding to the displayed precision). */
  ungroundedNumbers: string[];
}

/** LLM drafts the prereg; sample size and lock are deterministic and applied by the caller. */
export interface PreregDrafter {
  draft(input: { hypothesis: string; scan: RepoScan | null; now: Date }): Promise<PreregDraft>;
}

/** LLM narrates; GroundingValidator rejects invented numbers; falls back to a deterministic template memo. */
export interface MemoNarrator {
  narrate(input: { prereg: PreregBody; report: StatsReport; decision: Decision; now: Date }): Promise<Memo>;
}

export interface GroundingValidator {
  /** Every number in `memo` must appear (at its displayed precision) in `payload`. */
  validate(memo: Memo, payload: { report: StatsReport; decision: Decision; prereg: PreregBody }): GroundingResult;
}
