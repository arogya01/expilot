import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ExpilotError, type LlmMessage, type LlmToolDef } from "@expilot/contracts";
import { createAnthropicLlm, DEFAULT_ANTHROPIC_MODEL, toAnthropicMessages, type AnthropicLike } from "../src/llm/anthropic.js";
import { createMockLlm } from "../src/llm/mock.js";
import { assertSafeTools, completeWithTools, createRepoToolHost } from "../src/llm/tools.js";
import { loadConfig } from "../src/config.js";
import { scanRepo } from "../src/repo/scan.js";
import { tempDir, writeTree } from "./helpers.js";

function fakeClient(...responses: Partial<Anthropic.Message>[]): AnthropicLike & { calls: Anthropic.MessageCreateParamsNonStreaming[] } {
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  let i = 0;
  return {
    calls,
    messages: {
      async create(params) {
        calls.push(JSON.parse(JSON.stringify(params)) as Anthropic.MessageCreateParamsNonStreaming);
        const r = responses[Math.min(i++, responses.length - 1)] ?? {};
        return { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [], usage: { input_tokens: 11, output_tokens: 7 }, ...r } as unknown as Anthropic.Message;
      },
    },
  };
}

const readTool: LlmToolDef = { name: "grep_repo", kind: "read", description: "d", inputSchema: { type: "object", properties: {} } };

describe("Anthropic provider", () => {
  it("defaults to the current Sonnet, sends no temperature, and maps text + usage", async () => {
    const client = fakeClient({ content: [{ type: "text", text: "hello" }] as never });
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client });
    const res = await llm.complete({ purpose: "x", system: "sys", messages: [{ role: "user", content: "hi" }], temperature: 0.7 });
    expect(llm.name).toBe("anthropic");
    expect(res).toMatchObject({ text: "hello", structured: null, toolCalls: [], stopReason: "end_turn", model: "claude-sonnet-5-5", usage: { inputTokens: 11, outputTokens: 7 } });
    const sent = client.calls[0]!;
    expect(sent.model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(DEFAULT_ANTHROPIC_MODEL).toBe("claude-sonnet-5-5");
    expect(sent).not.toHaveProperty("temperature");
    expect(sent).not.toHaveProperty("tool_choice");
    expect(sent).not.toHaveProperty("thinking");
    expect(sent.system).toBe("sys");
    expect(sent.max_tokens).toBe(4096);
    expect(sent).not.toHaveProperty("output_config");
  });

  it("honours a configured model and caps max_tokens below the non-streaming limit", async () => {
    const client = fakeClient({ content: [{ type: "text", text: "ok" }] as never });
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: "claude-opus-5-5" }, { client });
    await llm.complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], maxTokens: 128_000 });
    expect(client.calls[0]).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000 });
  });

  it("requests structured output through output_config.format and parses the JSON text", async () => {
    const client = fakeClient({ content: [{ type: "text", text: '{"a":1}' }] as never });
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client, effort: "medium" });
    const schema = { type: "object", properties: { a: { type: "number" } } };
    const res = await llm.complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], responseSchema: schema });
    expect(client.calls[0]?.output_config).toEqual({ effort: "medium", format: { type: "json_schema", schema } });
    expect(res.structured).toEqual({ a: 1 });
    const bad = fakeClient({ content: [{ type: "text", text: "not json" }] as never });
    const res2 = await createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client: bad }).complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], responseSchema: schema });
    expect(res2).toMatchObject({ structured: null, text: "not json" });
  });

  it("maps tool_use blocks to toolCalls and sends read tools as Anthropic tools", async () => {
    const client = fakeClient({
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "looking" },
        { type: "tool_use", id: "tu_1", name: "grep_repo", input: { query: "trackEvent" } },
      ] as never,
    });
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client });
    const res = await llm.complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], tools: [readTool] });
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls).toEqual([{ id: "tu_1", name: "grep_repo", input: { query: "trackEvent" } }]);
    expect(client.calls[0]?.tools).toEqual([{ name: "grep_repo", description: "d", input_schema: { type: "object", properties: {} } }]);
  });

  it("reports a refusal as stopReason other with no text or structured output", async () => {
    const client = fakeClient({ stop_reason: "refusal", content: [{ type: "text", text: "I can't help" }] as never });
    const res = await createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client }).complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], responseSchema: {} });
    expect(res).toMatchObject({ stopReason: "other", text: null, structured: null });
  });

  it("replays the model's own content blocks (thinking included) unchanged on the next tool turn, merging parallel calls", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig-abc" };
    const client = fakeClient(
      {
        stop_reason: "tool_use",
        content: [thinking, { type: "tool_use", id: "tu_a", name: "grep_repo", input: { query: "a" } }, { type: "tool_use", id: "tu_b", name: "grep_repo", input: { query: "b" } }] as never,
      },
      { content: [{ type: "text", text: "{}" }] as never },
    );
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client });
    const first = await llm.complete({ purpose: "x", messages: [{ role: "user", content: "go" }], tools: [readTool] });
    const messages: LlmMessage[] = [
      { role: "user", content: "go" },
      ...first.toolCalls.map((c, i) => ({ role: "assistant" as const, content: i === 0 ? (first.text ?? "") : "", toolUse: { id: c.id, name: c.name, input: c.input } })),
      ...first.toolCalls.map((c) => ({ role: "user" as const, content: `{"result":"${c.id}"}`, toolResultFor: c.id })),
    ];
    await llm.complete({ purpose: "x", messages });
    const sent = client.calls[1]!.messages;
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual({ role: "assistant", content: [thinking, { type: "tool_use", id: "tu_a", name: "grep_repo", input: { query: "a" } }, { type: "tool_use", id: "tu_b", name: "grep_repo", input: { query: "b" } }] });
    expect(sent[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu_a", content: '{"result":"tu_a"}' },
        { type: "tool_result", tool_use_id: "tu_b", content: '{"result":"tu_b"}' },
      ],
    });
  });

  it("rebuilds assistant tool turns it has no raw record of, and drops empty text blocks", () => {
    const msgs = toAnthropicMessages([
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolUse: { id: "t1", name: "grep_repo", input: { query: "x" } } },
      { role: "user", content: "{}", toolResultFor: "t1" },
      { role: "assistant", content: "" },
      { role: "user", content: "retry please" },
    ]);
    expect(msgs).toEqual([
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "grep_repo", input: { query: "x" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{}" }, { type: "text", text: "retry please" }] },
    ]);
  });

  it("refuses to be built without a key, and never offers non-read/propose tools", async () => {
    expect(() => createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null })).toThrow(/ANTHROPIC_API_KEY/);
    const llm = createAnthropicLlm({ anthropicApiKey: null, anthropicModel: null }, { client: fakeClient() });
    const evil = { name: "complete_experiment", kind: "mutate", description: "d", inputSchema: {} } as unknown as LlmToolDef;
    await expect(llm.complete({ purpose: "x", messages: [{ role: "user", content: "hi" }], tools: [evil] })).rejects.toThrow(/only read and propose/);
  });

  it("does not leak the API key through errors from a real-client construction", () => {
    expect(() => createAnthropicLlm({ anthropicApiKey: "sk-ant-test-key-1234567890", anthropicModel: null })).not.toThrow();
  });
});

describe("tool safety", () => {
  it("assertSafeTools allows read and propose and rejects anything else", () => {
    expect(() => assertSafeTools([readTool, { ...readTool, name: "p", kind: "propose" }])).not.toThrow();
    expect(() => assertSafeTools(undefined)).not.toThrow();
    expect(() => assertSafeTools([{ ...readTool, kind: "mutate" } as unknown as LlmToolDef])).toThrow(ExpilotError);
    expect(() => assertSafeTools([{ ...readTool, kind: undefined } as unknown as LlmToolDef])).toThrow(/only read and propose/);
  });

  it("the mock provider enforces the same rule", async () => {
    await expect(createMockLlm().complete({ purpose: "prereg.draft", messages: [], tools: [{ ...readTool, kind: "write" } as unknown as LlmToolDef] })).rejects.toThrow(/only read and propose/);
  });

  it("the repo tool host offers only read tools, answers unknown or mutating tool names with an error, and survives bad input", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/a.ts": 'flagsmith.trackEvent("evt_one")\nconst z = useExperiment("my_flag")' });
    const scan = await scanRepo(root);
    const host = createRepoToolHost(root, scan);
    expect(host.tools.map((t) => t.kind)).toEqual(["read", "read", "read"]);
    expect(await host.run("list_tracked_events", {})).toMatchObject({ events: [{ event: "evt_one" }] });
    expect(await host.run("list_flag_usages", {})).toMatchObject({ usages: [{ flagKey: "my_flag" }] });
    expect(await host.run("grep_repo", { query: "evt_one" })).toMatchObject({ matches: [{ line: 1 }] });
    expect(await host.run("grep_repo", { query: 5 })).toEqual({ error: "query must be a string" });
    expect(await host.run("grep_repo", { query: "" })).toMatchObject({ error: expect.stringContaining("1-200") });
    for (const bad of ["complete_experiment", "start_experiment", "write_file", "approve"]) {
      expect(await host.run(bad, {})).toEqual({ error: `unknown tool "${bad}"` });
    }
    expect(await createRepoToolHost(null, null).run("grep_repo", { query: "x" })).toMatchObject({ matches: [] });
  });

  it("completeWithTools executes tool calls, feeds results back, and sends the final turn without tools", async () => {
    const root = await tempDir();
    await writeTree(root, { "src/a.ts": 'flagsmith.trackEvent("evt_one")' });
    const host = createRepoToolHost(root, await scanRepo(root));
    const seen: { tools: number; messages: number }[] = [];
    let turn = 0;
    const llm = {
      name: "loopy",
      async complete(req: Parameters<ReturnType<typeof createMockLlm>["complete"]>[0]) {
        seen.push({ tools: req.tools?.length ?? 0, messages: req.messages.length });
        turn++;
        if (req.tools) return { text: null, structured: null, toolCalls: [{ id: `t${turn}`, name: "list_tracked_events", input: {} }], stopReason: "tool_use" as const, model: "m" };
        return { text: null, structured: { done: true }, toolCalls: [], stopReason: "end_turn" as const, model: "m" };
      },
    };
    const { response, messages } = await completeWithTools(llm, { purpose: "x", messages: [{ role: "user", content: "go" }] }, host, { maxTurns: 3 });
    expect(response.structured).toEqual({ done: true });
    expect(seen).toEqual([
      { tools: 3, messages: 1 },
      { tools: 3, messages: 3 },
      { tools: 0, messages: 5 },
    ]);
    expect(messages[2]).toMatchObject({ role: "user", toolResultFor: "t1" });
    expect(messages[2]?.content).toContain("evt_one");
  });

  it("completeWithTools refuses a host carrying a mutating tool", async () => {
    const host = { tools: [{ ...readTool, kind: "mutate" } as unknown as LlmToolDef], run: async () => ({}) };
    await expect(completeWithTools(createMockLlm(), { purpose: "x", messages: [] }, host)).rejects.toThrow(/only read and propose/);
  });
});

describe("loadConfig", () => {
  it("defaults to the offline mock stack and never reads secrets into the wrong place", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({ flagsmith: "mock", llm: "mock", apiUrl: null, orgApiKey: null, anthropicApiKey: null, anthropicModel: null });
    expect(c.experimentsDir.endsWith("experiments")).toBe(true);
  });

  it("selects anthropic when a key is present, reads model aliases, and validates enums", () => {
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-ant-x", EXPILOT_MODEL: "claude-haiku-5-5" })).toMatchObject({ llm: "anthropic", anthropicModel: "claude-haiku-5-5" });
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-ant-x", EXPILOT_MODEL: "a", EXPILOT_ANTHROPIC_MODEL: "b" }).anthropicModel).toBe("b");
    expect(loadConfig({ ANTHROPIC_API_KEY: "sk-ant-x", EXPILOT_LLM: "mock" }).llm).toBe("mock");
    expect(() => loadConfig({ EXPILOT_FLAGSMITH: "prod" })).toThrow(/mock" or "live/);
    expect(() => loadConfig({ EXPILOT_LLM: "gpt" })).toThrow(/mock" or "anthropic/);
    expect(() => loadConfig({ FLAGSMITH_PROJECT_ID: "abc" })).toThrow(/integer/);
    expect(loadConfig({ FLAGSMITH_PROJECT_ID: "12", FLAGSMITH_API_URL: " http://x/api/v1/ " })).toMatchObject({ projectId: 12, apiUrl: "http://x/api/v1/" });
  });
});
