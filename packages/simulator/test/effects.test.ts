import { describe, expect, it } from "vitest";
import { conversionProbability, parseEffectSpec } from "../src/index.js";

describe("parseEffectSpec", () => {
  it("applies the primary event when no @event is given", () => {
    expect(parseEffectSpec("buy_now:+12%", "purchase")).toEqual([
      { variation: "buy_now", event: "purchase", relativeLift: 0.12 },
    ]);
  });

  it("parses explicit events, negatives, decimals and multiple items", () => {
    const got = parseEffectSpec("buy_now@refund_requested:+30%, buy_now:-5.5%", "purchase");
    expect(got).toHaveLength(2);
    expect(got[0]).toEqual({ variation: "buy_now", event: "refund_requested", relativeLift: 0.3 });
    expect(got[1]?.event).toBe("purchase");
    expect(got[1]?.relativeLift).toBeCloseTo(-0.055, 10);
  });

  it("treats an unsigned percent as positive", () => {
    expect(parseEffectSpec("v:10%", "e")[0]?.relativeLift).toBeCloseTo(0.1, 10);
  });

  it.each(["", "buy_now", "buy_now:12", "buy_now:+x%", ":+5%", "v:-100%", "v:-150%"])("rejects %j", (spec) => {
    expect(() => parseEffectSpec(spec, "e")).toThrow();
  });

  it("rejects duplicate variation/event pairs", () => {
    expect(() => parseEffectSpec("v:+1%,v:+2%", "e")).toThrow(/Duplicate/);
  });
});

describe("conversionProbability", () => {
  const effects = [{ variation: "v", event: "e", relativeLift: 0.5 }];
  it("multiplies baseline, persona and lift", () => {
    expect(conversionProbability(0.1, 2, effects, "v", "e")).toBeCloseTo(0.3, 10);
  });
  it("ignores effects for other variations or events", () => {
    expect(conversionProbability(0.1, 1, effects, "control", "e")).toBeCloseTo(0.1, 10);
    expect(conversionProbability(0.1, 1, effects, "v", "other")).toBeCloseTo(0.1, 10);
  });
  it("clamps to [0, 1]", () => {
    expect(conversionProbability(0.9, 2, effects, "v", "e")).toBe(1);
  });
});
