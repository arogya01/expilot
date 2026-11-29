import { describe, expect, it } from "vitest";
import { defaultPersonas, mulberry32, pickPersona, streamSeed } from "../src/index.js";

describe("rng", () => {
  it("is deterministic and within [0,1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
  it("gives distinct streams per index and seed", () => {
    expect(streamSeed(1, 0)).not.toBe(streamSeed(1, 1));
    expect(streamSeed(1, 0)).not.toBe(streamSeed(2, 0));
    expect(streamSeed(1, 5)).toBe(streamSeed(1, 5));
  });
});

describe("personas", () => {
  it("ships the three named personas with a share-weighted mean multiplier of 1", () => {
    const ps = defaultPersonas();
    expect(ps.map((p) => p.name)).toEqual(["Skimming shopper", "Careful buyer", "Mobile in a hurry"]);
    const total = ps.reduce((s, p) => s + p.share, 0);
    const mean = ps.reduce((s, p) => s + (p.share / total) * p.baselineMultiplier, 0);
    expect(mean).toBeCloseTo(1, 10);
  });
  it("pickPersona follows normalised shares", () => {
    const ps = defaultPersonas();
    expect(pickPersona(ps, 0).name).toBe("Skimming shopper");
    expect(pickPersona(ps, 0.4).name).toBe("Careful buyer");
    expect(pickPersona(ps, 0.99).name).toBe("Mobile in a hurry");
  });
});
