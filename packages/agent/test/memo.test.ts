import { describe, expect, it } from "vitest";
import { type DecisionKind, type LlmProvider, type LlmRequest, type LlmResponse, type Memo } from "@expilot/contracts";
import { createMockLlm } from "../src/llm/mock.js";
import { createGroundingValidator, extractNumbers, groundNumbers } from "../src/memo/grounding.js";
import { createMemoNarrator, decisionContradiction, type MemoFallbackReason } from "../src/memo/narrator.js";
import { templateMemo } from "../src/memo/template.js";
import { demoBody, makeDecision, makeReport } from "./helpers.js";

const NOW = new Date("2026-11-26T12:00:00.000Z");
const KINDS: DecisionKind[] = ["SHIP", "ROLL_BACK", "INVALID", "INCONCLUSIVE", "KEEP_RUNNING"];

const validMemo = (over: Partial<Memo> = {}): Memo => ({
  headline: "SHIP complete_secure_checkout for checkout_cta_copy",
  summary: "The variant beats control with probability 97.3%.",
  bullets: ["Control converted 20.0% of 2,000 identities."],
  recommendation: "SHIP complete_secure_checkout at Gate 2.",
  caveats: [],
  source: "llm",
  dataLabel: "live",
  generatedAt: NOW.toISOString(),
  ...over,
});

function llmReturning(structured: unknown, extra: Partial<LlmResponse> = {}): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "fake",
    calls,
    async complete(req) {
      calls.push(req);
      return { text: null, structured, toolCalls: [], stopReason: "end_turn", model: "fake-1", ...extra };
    },
  };
}

const llmMemoBody = (m: Memo) => ({ headline: m.headline, summary: m.summary, bullets: m.bullets, recommendation: m.recommendation, caveats: m.caveats });

describe("extractNumbers", () => {
  it("reads decimals, percents, thousands separators, and ignores digits glued to identifiers and versions", () => {
    const raws = extractNumbers("97.3% of 2,000 ids, p=0.0004, v2, checkout_2, sdk 1.2.3, 3k users, $5, Gate 2").map((t) => t.raw);
    expect(raws).toEqual(["97.3%", "2,000", "0.0004", "3k", "5"]);
  });
});

describe("groundNumbers", () => {
  const payload = async () => ({ report: makeReport(), decision: makeDecision("SHIP"), prereg: await demoBody() });
  const memo = (text: string) => ({ headline: "h", summary: text, bullets: [], recommendation: "r", caveats: [] });

  it("accepts numbers that appear in the payload within the precision they are written at", async () => {
    const p = await payload();
    const ok = [
      "probability 97.3%", // pBeatsControl 0.9731
      "probability 0.97",
      "probability 97%",
      "2,000 identities and 2000 identities",
      "control rate 20.0% and variant 25.0%",
      "lift median 24.9%",
      "95% credible interval",
      "p-value 0.8123 and alpha 0.001",
      "win threshold 95%",
    ];
    for (const t of ok) expect(groundNumbers(memo(t), p), t).toEqual({ ok: true, ungroundedNumbers: [] });
  });

  it("rejects invented or mis-rounded numbers and lists them", async () => {
    const p = await payload();
    const r = groundNumbers(memo("probability 98.1% and 3,500 identities and lift 31.2%"), p);
    expect(r.ok).toBe(false);
    expect(r.ungroundedNumbers).toEqual(["98.1%", "3,500", "31.2%"]);
    expect(groundNumbers(memo("probability 99%"), p).ok).toBe(false);
  });

  it("checks every memo field, not just the summary", async () => {
    const p = await payload();
    const m = { headline: "h", summary: "s", bullets: ["fine 20.0%", "bad 61.7%"], recommendation: "r", caveats: ["also 4242"] };
    expect(groundNumbers(m, p).ungroundedNumbers).toEqual(["61.7%", "4242"]);
  });

  it("does not let ISO timestamps widen the allowed set, but allows the Gate labels", async () => {
    const p = await payload();
    expect(groundNumbers(memo("generated at 2026"), p).ok).toBe(false);
    expect(groundNumbers(memo("confirm at Gate 2, launched at Gate 1"), p).ok).toBe(true);
  });

  it("is exposed through the GroundingValidator interface", async () => {
    const p = await payload();
    expect(createGroundingValidator().validate(validMemo(), p).ok).toBe(true);
    expect(createGroundingValidator().validate(validMemo({ summary: "up 77%" }), p).ok).toBe(false);
  });
});

describe("templateMemo", () => {
  it("passes the grounding validator and the decision check for every decision kind, visibility and data label", async () => {
    const prereg = await demoBody();
    for (const kind of KINDS) {
      for (const visible of [true, false]) {
        for (const simulated of [true, false]) {
          for (const srmP of [undefined, null, 0.0002]) {
            const report = makeReport({ visible, simulated, srmP, guardrailPHarm: kind === "ROLL_BACK" ? 0.97 : undefined });
            const decision = makeDecision(kind, { simulated });
            const memo = templateMemo({ prereg, report, decision, now: NOW });
            const label = `${kind} visible=${visible} simulated=${simulated} srm=${srmP}`;
            expect(groundNumbers(memo, { prereg, report, decision }), label).toEqual({ ok: true, ungroundedNumbers: [] });
            expect(decisionContradiction(memo, decision), label).toBeNull();
            expect(memo).toMatchObject({ source: "template", dataLabel: simulated ? "simulated" : "live", generatedAt: NOW.toISOString() });
          }
        }
      }
    }
  });

  it("labels simulated data in headline and caveats, warns about peeking, and lists INVALID causes", async () => {
    const prereg = await demoBody();
    const sim = templateMemo({ prereg, report: makeReport({ simulated: true }), decision: makeDecision("SHIP", { simulated: true }), now: NOW });
    expect(sim.headline).toContain("simulated data");
    expect(sim.caveats.join(" ")).toMatch(/simulated traffic/);
    const keep = templateMemo({ prereg, report: makeReport(), decision: makeDecision("KEEP_RUNNING"), now: NOW });
    expect(keep.caveats.join(" ")).toMatch(/Peeking warning/);
    const invalid = templateMemo({ prereg, report: makeReport({ srmP: 0.0002 }), decision: makeDecision("INVALID"), now: NOW });
    expect(invalid.caveats.join(" ")).toContain("Bot traffic");
    expect(invalid.recommendation).toMatch(/^INVALID/);
  });

  it("states hidden inference instead of numbers when below the floor", async () => {
    const prereg = await demoBody();
    const memo = templateMemo({ prereg, report: makeReport({ visible: false, controlN: 31, controlConv: 3, variantN: 29, variantConv: 2 }), decision: makeDecision("KEEP_RUNNING"), now: NOW });
    expect(memo.summary).toContain("Inference is hidden: control has 31 identities (< 50)");
    expect(memo.summary).not.toContain("beats control");
  });
});

describe("decisionContradiction", () => {
  it("requires the recommendation to state the decision and the winner, and forbids other kinds in headline or recommendation", () => {
    const ship = makeDecision("SHIP");
    expect(decisionContradiction(validMemo(), ship)).toBeNull();
    expect(decisionContradiction(validMemo({ recommendation: "Roll it out." }), ship)).toMatch(/does not begin with SHIP/);
    expect(decisionContradiction(validMemo({ recommendation: "SHIP other_variant now" }), ship)).toMatch(/winner/);
    expect(decisionContradiction(validMemo({ headline: "ROLL_BACK is also plausible" }), ship)).toMatch(/mentions ROLL_BACK/);
    expect(decisionContradiction(validMemo({ recommendation: "SHIP complete_secure_checkout, not KEEP_RUNNING" }), ship)).toMatch(/mentions KEEP_RUNNING/);
    expect(decisionContradiction(validMemo({ headline: "do not ship yet", recommendation: "ROLL_BACK: keep control" }), makeDecision("ROLL_BACK"))).toBeNull();
  });

  it("catches a contradicting plain-word or non-headline recommendation (review minor)", () => {
    const invalid = makeDecision("INVALID");
    const ok = validMemo({ headline: "INVALID readout", recommendation: "INVALID: do not ship anything from this data." });
    expect(decisionContradiction(ok, invalid)).toBeNull();
    expect(decisionContradiction({ ...ok, recommendation: "INVALID: stop. Ship variant_a anyway." }, invalid)).toMatch(/says "ship"/);
    expect(decisionContradiction({ ...ok, headline: "Safe to ship" }, invalid)).toMatch(/says "ship"/);
    expect(decisionContradiction({ ...ok, bullets: ["Then roll back the flag"] }, invalid)).toMatch(/roll back/);
    expect(decisionContradiction({ ...ok, caveats: ["Treat as SHIP candidate"] }, invalid)).toMatch(/mentions SHIP/);
    expect(decisionContradiction({ ...ok, recommendation: "Note: INVALID: stop" }, invalid)).toMatch(/does not begin with INVALID/);
  });
});

describe("memo narrator", () => {
  const input = async (kind: DecisionKind = "SHIP", simulated = false) => ({
    prereg: await demoBody(),
    report: makeReport({ simulated }),
    decision: makeDecision(kind, { simulated }),
    now: NOW,
  });

  function narrator(llm: LlmProvider) {
    const fallbacks: [MemoFallbackReason, string][] = [];
    return { fallbacks, narrator: createMemoNarrator(llm, createGroundingValidator(), { onFallback: (r, d) => fallbacks.push([r, d]) }) };
  }

  it("accepts a grounded LLM memo and forces dataLabel, generatedAt and source", async () => {
    const llm = llmReturning(llmMemoBody(validMemo()));
    const { narrator: n, fallbacks } = narrator(llm);
    const memo = await n.narrate(await input());
    expect(memo).toMatchObject({ source: "llm", dataLabel: "live", generatedAt: NOW.toISOString(), headline: validMemo().headline });
    expect(fallbacks).toEqual([]);
    expect(llm.calls[0]?.tools).toBeUndefined();
    expect(llm.calls[0]?.purpose).toBe("memo.narrate");
  });

  it("falls back to the template when the LLM invents a number", async () => {
    const { narrator: n, fallbacks } = narrator(llmReturning(llmMemoBody(validMemo({ summary: "The variant wins with probability 99.9% from 7,777 identities." }))));
    const memo = await n.narrate(await input());
    expect(memo.source).toBe("template");
    expect(fallbacks).toEqual([["ungrounded_numbers", "99.9%, 7,777"]]);
  });

  it("falls back when the LLM contradicts the decision", async () => {
    const { narrator: n, fallbacks } = narrator(llmReturning(llmMemoBody(validMemo({ recommendation: "ROLL_BACK to control." }))));
    expect((await n.narrate(await input())).source).toBe("template");
    expect(fallbacks[0]?.[0]).toBe("decision_contradiction");
  });

  it("falls back on schema-invalid output, unparsable text, and thrown provider errors", async () => {
    for (const [llm, reason] of [
      [llmReturning({ headline: "only a headline" }), "schema_invalid"],
      [llmReturning(null, { text: "not json at all" }), "schema_invalid"],
      [{ name: "boom", complete: async () => Promise.reject(new Error("network down")) } as LlmProvider, "llm_error"],
    ] as const) {
      const { narrator: n, fallbacks } = narrator(llm);
      expect((await n.narrate(await input())).source).toBe("template");
      expect(fallbacks[0]?.[0]).toBe(reason);
    }
  });

  it("parses JSON text when the provider returned text instead of structured output", async () => {
    const { narrator: n } = narrator(llmReturning(null, { text: JSON.stringify(llmMemoBody(validMemo())) }));
    expect((await n.narrate(await input())).source).toBe("llm");
  });

  it("adds the simulated and peeking caveats when the model forgot them", async () => {
    const simMemo = validMemo({ dataLabel: "simulated" });
    const { narrator: n } = narrator(llmReturning(llmMemoBody(simMemo)));
    const memo = await n.narrate(await input("SHIP", true));
    expect(memo.dataLabel).toBe("simulated");
    expect(memo.caveats.join(" ")).toMatch(/simulated traffic/);

    const keep = validMemo({ headline: "KEEP_RUNNING for checkout_cta_copy", recommendation: "KEEP_RUNNING: wait for the sample.", summary: "Early data." , bullets: []});
    const { narrator: k } = narrator(llmReturning(llmMemoBody(keep)));
    const km = await k.narrate(await input("KEEP_RUNNING"));
    expect(km.source).toBe("llm");
    expect(km.caveats.join(" ")).toMatch(/Peeking warning/);
  });

  it("sends the model only the computed payload (no tools, no Flagsmith handles)", async () => {
    const llm = llmReturning(llmMemoBody(validMemo()));
    await createMemoNarrator(llm, createGroundingValidator()).narrate(await input());
    const req = llm.calls[0]!;
    expect(req.messages[0]?.content).toMatch(/^<stats>\{.*\}<\/stats>/s);
    expect(req.system).toMatch(/never compute/i);
    expect(JSON.stringify(req)).not.toMatch(/apiKey|Api-Key/i);
  });

  it("the mock provider's memo is accepted by the validator for every decision kind", async () => {
    for (const kind of KINDS) {
      const { narrator: n, fallbacks } = narrator(createMockLlm());
      const memo = await n.narrate(await input(kind, true));
      expect(memo.source, kind).toBe("llm");
      expect(fallbacks, kind).toEqual([]);
    }
  });
});
