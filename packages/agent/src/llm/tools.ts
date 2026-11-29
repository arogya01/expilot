import { ExpilotError, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse, type LlmToolDef, type RepoScan } from "@expilot/contracts";
import { grepRepo } from "../repo/grep.js";

/**
 * SAFETY: the LLM may only be offered tools of kind "read" or "propose". The type already forbids anything
 * else, this is the runtime backstop (a cast, a JSON-loaded definition, a future edit) enforced by every
 * provider and by the tool loop. There is no tool in this package that can reach the Flagsmith admin client.
 */
export function assertSafeTools(tools: readonly LlmToolDef[] | undefined): void {
  for (const t of tools ?? []) {
    const kind: unknown = (t as { kind?: unknown }).kind;
    if (kind !== "read" && kind !== "propose") {
      throw new ExpilotError(`Refusing to offer LLM tool ${JSON.stringify(t.name)} of kind ${JSON.stringify(kind)}: only read and propose tools are allowed`);
    }
  }
}

export interface ToolHost {
  tools: LlmToolDef[];
  /** Executes a tool the model asked for. Unknown names and handler errors come back as `{error}` results. */
  run(name: string, input: Record<string, unknown>): Promise<unknown>;
}

const MAX_RESULT_CHARS = 8000;

/** The read-only tools offered while drafting a pre-registration. */
export function createRepoToolHost(root: string | null, scan: RepoScan | null): ToolHost {
  const tools: LlmToolDef[] = [
    {
      name: "list_tracked_events",
      kind: "read",
      description: "List the event names already passed to trackEvent() in the target repo, with file:line. Prefer these for metrics.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "list_flag_usages",
      kind: "read",
      description: "List feature-flag call sites (getExperimentFlag, useExperiment, ...) with the string literals compared near each call.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "grep_repo",
      kind: "read",
      description: "Case-insensitive literal substring search over the target repo (not a regex). Returns at most 40 file:line matches.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "Literal text to find, 1-200 characters" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
  ];
  assertSafeTools(tools);
  return {
    tools,
    async run(name, input) {
      try {
        switch (name) {
          case "list_tracked_events": {
            if (!scan) return { events: [], note: "no repo scan available" };
            return { events: scan.trackedEvents };
          }
          case "list_flag_usages": {
            if (!scan) return { usages: [], note: "no repo scan available" };
            return { usages: scan.flagUsages };
          }
          case "grep_repo": {
            if (root === null) return { matches: [], note: "no repo available" };
            const q = input.query;
            if (typeof q !== "string") return { error: "query must be a string" };
            return await grepRepo(root, q);
          }
          default:
            return { error: `unknown tool ${JSON.stringify(name)}` };
        }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

function serialise(result: unknown): string {
  const text = JSON.stringify(result) ?? "null";
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}...[truncated]` : text;
}

export interface ToolLoopOptions {
  /** Maximum model turns. The last turn is sent WITHOUT tools so the model must answer. Default 6. */
  maxTurns?: number;
}

/**
 * Drives `llm` with a read-only tool host until it answers without requesting tools.
 * Returns the final response plus the full message history (for a corrective retry).
 */
export async function completeWithTools(
  llm: LlmProvider,
  request: LlmRequest,
  host: ToolHost,
  options: ToolLoopOptions = {},
): Promise<{ response: LlmResponse; messages: LlmMessage[] }> {
  assertSafeTools(host.tools);
  const maxTurns = options.maxTurns ?? 6;
  const messages: LlmMessage[] = [...request.messages];
  const { tools: _ignored, ...base } = request;
  for (let turn = 0; turn < maxTurns; turn++) {
    const last = turn === maxTurns - 1;
    const response = await llm.complete({ ...base, messages, ...(last ? {} : { tools: host.tools }) });
    if (last || response.toolCalls.length === 0) return { response, messages };
    response.toolCalls.forEach((call, i) => {
      messages.push({ role: "assistant", content: i === 0 ? (response.text ?? "") : "", toolUse: { id: call.id, name: call.name, input: call.input } });
    });
    for (const call of response.toolCalls) {
      messages.push({ role: "user", content: serialise(await host.run(call.name, call.input)), toolResultFor: call.id });
    }
  }
  throw new ExpilotError("tool loop ended without a response");
}
