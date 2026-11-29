import { describe, expect, it } from "vitest";
import type { Decision, ExperimentView, StatsReport } from "@expilot/contracts";
import { armName, closeLabel, humanize, valueText, verdict } from "../src/web/plain.js";

type Body = ExperimentView["prereg"]["body"];
const body = {
  control: { value: "Buy now" },
  variations: [{ key: "complete_secure_checkout", value: { type: "unicode", value: "Complete secure checkout" }, weight: 50 }],
  guardrails: [{ metric: { event: "refund_requested" }, tolerance: 0.1 }],
} as unknown as Body;

const arm = (variantKey: string, identities: number) => ({ variantKey, identities, conversions: 0, fractionOfMin: 0.5 });
const report = (over: Partial<StatsReport> = {}) =>
  ({
    primary: { event: "checkout_completed", comparisons: [{ variantKey: "complete_secure_checkout", pBeatsControl: 0.9961 }], arms: [], inference: { visible: true, hiddenReason: null } },
    guardrails: [{ event: "refund_requested", breached: false, comparisons: [], inference: { visible: true, hiddenReason: null } }],
    sample: { minIdentitiesPerArm: 2200, maxIdentitiesPerArm: 8800, minDurationHours: 0, elapsedHours: 1, arms: [arm("control", 1100), arm("complete_secure_checkout", 1150)], progress: 0.5 },
    ...over,
  }) as unknown as StatsReport;
const decision = (rule: Decision["rule"], winner: string | null = null) => ({ rule, winner }) as unknown as Decision;

describe("plain-language helpers", () => {
  it("reads flag values and event names the way a person would", () => {
    expect(valueText({ type: "unicode", value: "Complete secure checkout" })).toBe("Complete secure checkout");
    expect(valueText("Buy now")).toBe("Buy now");
    expect(humanize("checkout_completed")).toBe("checkout completed");
  });

  it("names arms by Control and Variant copy", () => {
    expect(armName(body, "control")).toBe("Control (“Buy now”)");
    expect(armName(body, "complete_secure_checkout")).toBe("“Complete secure checkout”");
    expect(closeLabel(body, "complete_secure_checkout")).toBe("Roll out “Complete secure checkout” to 100%");
  });

  it("SHIP says who won and how sure, from the computed numbers", () => {
    const v = verdict(decision("PRIMARY_WIN", "complete_secure_checkout"), report(), body);
    expect(v.badge).toBe("Ready to ship");
    expect(v.headline).toBe("“Complete secure checkout” wins");
    expect(v.detail).toContain("99.6% sure");
  });

  it("ROLL_BACK names the guardrail that breached", () => {
    const r = report({ guardrails: [{ event: "refund_requested", breached: true, comparisons: [{ variantKey: "complete_secure_checkout", breached: true }] }] as unknown as StatsReport["guardrails"] });
    const v = verdict(decision("GUARDRAIL_HARM"), r, body);
    expect(v.tone).toBe("bad");
    expect(v.badge).toBe("Roll back");
    expect(v.headline).toContain("breached guardrail refund requested");
  });

  it("early looks say too early, with the slowest arm's count", () => {
    const v = verdict(decision("BELOW_MIN_SAMPLE"), report(), body);
    expect(v.headline).toBe("Too early to call");
    expect(v.detail).toContain("1,100 of 2,200");
  });

  it("covers every rule", () => {
    for (const rule of ["SRM_FAILED", "BELOW_MIN_DURATION", "NO_WINNER_YET", "STALE_RESULTS", "MAX_SAMPLE_NO_WINNER"] as const) {
      expect(verdict(decision(rule), report(), body).headline.length).toBeGreaterThan(0);
    }
  });
});

describe("sureText", () => {
  it("never shows a rounded-up certainty", async () => {
    const { sureText } = await import("../src/web/plain.js");
    expect(sureText(0.99999)).toBe("over 99.9%");
    expect(sureText(0.9961)).toBe("99.6%");
  });
});
