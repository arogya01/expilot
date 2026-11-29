import Anthropic from "@anthropic-ai/sdk";
import { ExpilotError, type ExpilotConfig, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse } from "@expilot/contracts";
import { assertSafeTools } from "./tools.js";

/** Current Sonnet (claude-api skill, 2026-11): fast enough for drafting and narration. Override with EXPILOT_ANTHROPIC_MODEL / EXPILOT_MODEL. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
/** Non-streaming requests stay under SDK HTTP timeouts at or below this many output tokens. */
const MAX_NON_STREAMING_TOKENS = 16000;
const DEFAULT_MAX_TOKENS = 4096;
const RAW_STORE_LIMIT = 512;

/** The slice of the SDK client this provider uses; tests inject a fake. */
export interface AnthropicLike {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface AnthropicLlmOptions {
  /** Inject a client (tests). Default: a real SDK client; the SDK honours ANTHROPIC_BASE_URL. */
  client?: AnthropicLike;
  /** Optional effort level; omitted by default because not every model accepts it. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

interface RawTurn {
  key: string;
  blocks: Anthropic.ContentBlockParam[];
}

/**
 * Faithful tool-loop replay. Sonnet 5.5 reasons with thinking blocks that are only valid when replayed unchanged,
 * and `LlmMessage` cannot carry them. The provider therefore remembers each tool-calling response's raw content
 * blocks (keyed by tool_use id) and replays them verbatim instead of rebuilding the assistant turn.
 */
export class RawTurnStore {
  private readonly byToolId = new Map<string, RawTurn>();
  private counter = 0;

  remember(toolIds: string[], blocks: Anthropic.ContentBlockParam[]): void {
    const turn: RawTurn = { key: `turn_${this.counter++}`, blocks };
    for (const id of toolIds) this.byToolId.set(id, turn);
    while (this.byToolId.size > RAW_STORE_LIMIT) {
      const oldest = this.byToolId.keys().next().value;
      if (oldest === undefined) break;
      this.byToolId.delete(oldest);
    }
  }

  get(toolId: string): RawTurn | undefined {
    return this.byToolId.get(toolId);
  }
}

function push(out: Anthropic.MessageParam[], role: "user" | "assistant", blocks: Anthropic.ContentBlockParam[]): void {
  if (blocks.length === 0) return;
  const last = out[out.length - 1];
  if (last && last.role === role && Array.isArray(last.content)) last.content.push(...blocks);
  else out.push({ role, content: [...blocks] });
}

/**
 * LlmMessage[] -> Anthropic messages. Consecutive assistant tool requests become ONE assistant turn and their
 * tool results ONE user turn (parallel tool use). Empty text is dropped (the API rejects empty text blocks).
 */
export function toAnthropicMessages(messages: readonly LlmMessage[], store: RawTurnStore = new RawTurnStore()): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const replayed = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant") {
      if (m.toolUse) {
        const raw = store.get(m.toolUse.id);
        if (raw) {
          if (!replayed.has(raw.key)) {
            replayed.add(raw.key);
            push(out, "assistant", raw.blocks);
          }
        } else {
          const blocks: Anthropic.ContentBlockParam[] = [];
          if (m.content !== "") blocks.push({ type: "text", text: m.content });
          blocks.push({ type: "tool_use", id: m.toolUse.id, name: m.toolUse.name, input: m.toolUse.input });
          push(out, "assistant", blocks);
        }
      } else if (m.content !== "") {
        push(out, "assistant", [{ type: "text", text: m.content }]);
      }
    } else if (m.toolResultFor !== undefined) {
      push(out, "user", [{ type: "tool_result", tool_use_id: m.toolResultFor, content: m.content }]);
    } else if (m.content !== "") {
      push(out, "user", [{ type: "text", text: m.content }]);
    }
  }
  return out;
}

function stopReasonOf(r: Anthropic.Message["stop_reason"]): LlmResponse["stopReason"] {
  if (r === "end_turn" || r === "stop_sequence") return "end_turn";
  if (r === "tool_use") return "tool_use";
  if (r === "max_tokens") return "max_tokens";
  return "other";
}

/**
 * Anthropic provider. Reads the key from config (ANTHROPIC_API_KEY at runtime) and never logs it.
 * Notes for Sonnet 5.5: `temperature` is never sent (non-default values are rejected); thinking is left at the
 * model default (adaptive) and thinking blocks are replayed unchanged in tool loops; forced `tool_choice` is
 * never used (rejected by this model): structured output goes through `output_config.format` instead; a
 * `refusal` stop reason is reported as stopReason "other" with no text, which callers treat as a failed draft or a
 * template-memo fallback.
 */
export function createAnthropicLlm(config: Pick<ExpilotConfig, "anthropicApiKey" | "anthropicModel">, options: AnthropicLlmOptions = {}): LlmProvider {
  const model = config.anthropicModel ?? DEFAULT_ANTHROPIC_MODEL;
  let client = options.client;
  if (!client) {
    if (!config.anthropicApiKey) throw new ExpilotError("EXPILOT_LLM=anthropic needs ANTHROPIC_API_KEY (or use EXPILOT_LLM=mock)");
    client = new Anthropic({ apiKey: config.anthropicApiKey, timeout: 120_000 }) as AnthropicLike;
  }
  const api = client;
  const store = new RawTurnStore();

  return {
    name: "anthropic",
    async complete(request: LlmRequest): Promise<LlmResponse> {
      assertSafeTools(request.tools);
      const params: Anthropic.MessageCreateParamsNonStreaming = {
        model,
        max_tokens: Math.min(request.maxTokens ?? DEFAULT_MAX_TOKENS, MAX_NON_STREAMING_TOKENS),
        messages: toAnthropicMessages(request.messages, store),
        ...(request.system ? { system: request.system } : {}),
        ...(request.tools && request.tools.length > 0
          ? {
              tools: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
              })),
            }
          : {}),
        ...(request.responseSchema || options.effort
          ? {
              output_config: {
                ...(options.effort ? { effort: options.effort } : {}),
                ...(request.responseSchema ? { format: { type: "json_schema" as const, schema: request.responseSchema } } : {}),
              },
            }
          : {}),
      };
      const res = await api.messages.create(params);

      const toolUses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (toolUses.length > 0) {
        store.remember(
          toolUses.map((b) => b.id),
          res.content as unknown as Anthropic.ContentBlockParam[],
        );
      }
      const refused = res.stop_reason === "refusal";
      const text = refused
        ? null
        : res.content
            .filter((b): b is Anthropic.TextBlock => b.type === "text")
            .map((b) => b.text)
            .join("") || null;
      let structured: unknown = null;
      if (request.responseSchema && text !== null && toolUses.length === 0) {
        try {
          structured = JSON.parse(text) as unknown;
        } catch {
          structured = null;
        }
      }
      return {
        text,
        structured,
        toolCalls: toolUses.map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> })),
        stopReason: stopReasonOf(res.stop_reason),
        model: res.model,
        usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
      };
    },
  };
}
