import { DecisionSchema, PreregBodySchema, StatsReportSchema, type LlmProvider, type LlmRequest, type LlmResponse } from "@expilot/contracts";
import { z } from "zod";
import { templateMemo } from "../memo/template.js";
import { slugify } from "../prereg/llmDraft.js";
import { assertSafeTools } from "./tools.js";

/** The hypothesis the bundled demo is built around. */
export const DEMO_HYPOTHESIS =
  "Changing the checkout CTA from 'Buy now' to 'Complete secure checkout' increases completed checkouts without increasing refund requests";

export const MOCK_MODEL = "expilot-mock-1";

function respond(partial: Partial<LlmResponse>): LlmResponse {
  return { text: null, structured: null, toolCalls: [], stopReason: "end_turn", model: MOCK_MODEL, ...partial };
}

function isDemo(hypothesis: string): boolean {
  return /buy now/i.test(hypothesis) && /complete secure checkout/i.test(hypothesis);
}

function firstUserText(request: LlmRequest): string {
  return request.messages.find((m) => m.role === "user" && m.toolResultFor === undefined)?.content ?? "";
}

function eventsFromToolResult(request: LlmRequest): string[] | null {
  const result = request.messages.find((m) => m.toolResultFor !== undefined);
  if (!result) return null;
  try {
    const parsed = z.object({ events: z.array(z.object({ event: z.string() })) }).safeParse(JSON.parse(result.content));
    return parsed.success ? [...new Set(parsed.data.events.map((e) => e.event))] : [];
  } catch {
    return [];
  }
}

const SLUG_RE = /^[-a-zA-Z0-9_]+$/;

/** The flag the repo already evaluates and the treatment key its code compares against, from the <repo_scan> in the prompt. */
function flagFromScan(request: LlmRequest): { flagKey: string; variation: string | null } | null {
  const raw = /<repo_scan>([\s\S]*?)<\/repo_scan>/.exec(firstUserText(request))?.[1];
  if (!raw) return null;
  try {
    const parsed = z.object({ flagUsages: z.array(z.object({ flagKey: z.string(), variationLiterals: z.array(z.string()) })) }).safeParse(JSON.parse(raw));
    const usage = parsed.success ? parsed.data.flagUsages[0] : undefined;
    if (!usage || !SLUG_RE.test(usage.flagKey)) return null;
    const variation = usage.variationLiterals.find((v) => v !== "control" && SLUG_RE.test(v)) ?? null;
    return { flagKey: usage.flagKey, variation };
  } catch {
    return null;
  }
}

function draft(request: LlmRequest): LlmResponse {
  const wantsTool = request.tools?.some((t) => t.name === "list_tracked_events") ?? false;
  const tracked = eventsFromToolResult(request);
  if (tracked === null && wantsTool) {
    return respond({ toolCalls: [{ id: "mock_tool_1", name: "list_tracked_events", input: {} }], stopReason: "tool_use" });
  }
  const events = tracked ?? [];
  const hypothesis = /<hypothesis>([\s\S]*?)<\/hypothesis>/.exec(firstUserText(request))?.[1]?.trim() ?? "";
  const forcedKey = /Use experimentKey "([^"]+)"/.exec(firstUserText(request))?.[1];

  if (isDemo(hypothesis)) {
    const primary = events.find((e) => /checkout.*(complet|success|paid)|purchase|order.*(complet|placed)/i.test(e)) ?? "checkout_completed";
    const guardrail = events.find((e) => /refund/i.test(e)) ?? "refund_requested";
    return respond({
      structured: {
        experimentKey: forcedKey ?? "checkout_cta_copy",
        controlLabel: "Buy now",
        controlType: "string",
        controlValue: "Buy now",
        variations: [{ key: "complete_secure_checkout", label: "Complete secure checkout", type: "string", value: "Complete secure checkout", weightPercent: 50 }],
        primaryMetric: { name: "Completed checkouts", description: "Identity completed a checkout at least once", event: primary, direction: "up" },
        guardrails: [{ name: "Refund requests", description: "Identity requested a refund at least once", event: guardrail, direction: "down", tolerance: 0.05 }],
        baselineRate: 0.2,
        mde: 0.25,
        minDurationHours: 0,
        rationale:
          "A clearer, reassuring CTA should lift checkout completion; refund requests guard against pushing buyers who then regret it. Baseline and MDE are demo assumptions.",
        groundedEvents: [primary, guardrail].filter((e) => events.includes(e)),
        notes: [
          "Demo configuration: the minimum duration gate is 0 so simulated traffic can reach a decision immediately. Use at least one full business cycle for real traffic.",
          "Baseline rate and MDE are assumptions for the demo, not measurements.",
        ],
      },
      stopReason: "end_turn",
    });
  }

  // Ground the proposal in the code under test: the flag it already evaluates and the variation it already compares against.
  // Otherwise the default plan would fail its own preflight (variation_keys_match) against that very repo.
  const scanned = flagFromScan(request);
  const key = forcedKey ?? scanned?.flagKey ?? slugify(hypothesis, 40);
  const variationKey = scanned?.variation ?? "variant_b";
  const primary = events[0] ?? `${key}_converted`;
  const guardrail = events.find((e) => e !== primary && /error|refund|cancel|fail|bounce|unsubscribe/i.test(e));
  return respond({
    structured: {
      experimentKey: key,
      controlLabel: "Control",
      controlType: "string",
      controlValue: "control",
      variations: [{ key: variationKey, label: variationKey, type: "string", value: variationKey, weightPercent: 50 }],
      primaryMetric: { name: "Primary conversion", description: "Identity converted at least once", event: primary, direction: "up" },
      guardrails: guardrail
        ? [{ name: "Guardrail", description: "Identity hit the guardrail event at least once", event: guardrail, direction: "down", tolerance: 0.05 }]
        : [],
      baselineRate: 0.1,
      mde: 0.2,
      minDurationHours: 168,
      rationale: "Generic mock proposal: one treatment against control, first tracked event as the primary metric.",
      groundedEvents: events.includes(primary) ? [primary] : [],
      notes: [
        "Generic mock proposal; review every field before locking.",
        ...(scanned ? [`Flag and variation key (${scanned.flagKey} / ${variationKey}) were read from the repo scan, so the preflight can match them against the code.`] : []),
      ],
    },
  });
}

function narrate(request: LlmRequest): LlmResponse {
  const raw = /<stats>([\s\S]*)<\/stats>/.exec(firstUserText(request))?.[1];
  let payload: unknown = null;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    payload = null;
  }
  const parsed = z.object({ prereg: PreregBodySchema, report: StatsReportSchema, decision: DecisionSchema }).safeParse(payload);
  if (!parsed.success) return respond({ text: "mock memo: unreadable stats payload" });
  const at = Date.parse(parsed.data.report.computedAt);
  const memo = templateMemo({ ...parsed.data, now: new Date(Number.isNaN(at) ? 0 : at) });
  return respond({
    structured: { headline: memo.headline, summary: memo.summary, bullets: memo.bullets, recommendation: memo.recommendation, caveats: memo.caveats },
  });
}

/**
 * Deterministic offline provider (no network, no randomness). It "reads" the same inputs a real model would:
 *  - prereg.draft: first asks for list_tracked_events, then returns a proposal. The bundled demo hypothesis gets the
 *    canned checkout_cta_copy proposal (events taken from the repo scan when present); anything else a generic one.
 *  - memo.narrate: restates the computed stats with the deterministic template wording (so it passes grounding).
 */
export function createMockLlm(): LlmProvider {
  return {
    name: "mock",
    async complete(request: LlmRequest): Promise<LlmResponse> {
      assertSafeTools(request.tools);
      switch (request.purpose) {
        case "prereg.draft":
          return draft(request);
        case "memo.narrate":
          return narrate(request);
        default:
          return respond({ text: `mock response for ${request.purpose}` });
      }
    },
  };
}
