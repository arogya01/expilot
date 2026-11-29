import { describe, expect, it } from "vitest";
import { chiSquareSurvival, lnGamma, normalCdf, normalQuantile, regularizedBeta, regularizedGammaP } from "../src/index.js";

describe("special functions", () => {
  it("lnGamma matches factorials and Gamma(1/2) = sqrt(pi)", () => {
    expect(Math.exp(lnGamma(5))).toBeCloseTo(24, 10);
    expect(Math.exp(lnGamma(11))).toBeCloseTo(3628800, 4);
    expect(lnGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 12);
    expect(lnGamma(0.25)).toBeCloseTo(Math.log(3.6256099082219083), 12);
  });

  it("regularizedBeta matches closed forms", () => {
    expect(regularizedBeta(0.3, 1, 1)).toBeCloseTo(0.3, 12);
    for (const x of [0.1, 0.5, 0.8]) {
      expect(regularizedBeta(x, 2, 2)).toBeCloseTo(3 * x * x - 2 * x ** 3, 12);
      expect(regularizedBeta(x, 3, 1)).toBeCloseTo(x ** 3, 12);
      expect(regularizedBeta(x, 1, 3)).toBeCloseTo(1 - (1 - x) ** 3, 12);
    }
    expect(regularizedBeta(0.5, 7, 7)).toBeCloseTo(0.5, 12);
    expect(regularizedBeta(0, 2, 3)).toBe(0);
    expect(regularizedBeta(1, 2, 3)).toBe(1);
  });

  it("regularizedBeta is stable for large parameters", () => {
    expect(regularizedBeta(0.5, 5000, 5000)).toBeCloseTo(0.5, 9);
    expect(regularizedBeta(0.52, 5000, 5000)).toBeGreaterThan(0.99);
  });

  it("regularizedGammaP(1, x) = 1 - exp(-x)", () => {
    for (const x of [0.2, 1, 3, 12]) expect(regularizedGammaP(1, x)).toBeCloseTo(1 - Math.exp(-x), 12);
  });

  it("chi-square survival matches table critical values", () => {
    expect(chiSquareSurvival(3.841459, 1)).toBeCloseTo(0.05, 6);
    expect(chiSquareSurvival(6.634897, 1)).toBeCloseTo(0.01, 6);
    expect(chiSquareSurvival(10.827566, 1)).toBeCloseTo(0.001, 7);
    expect(chiSquareSurvival(5.991465, 2)).toBeCloseTo(0.05, 6);
    expect(chiSquareSurvival(7.814728, 3)).toBeCloseTo(0.05, 6);
    expect(chiSquareSurvival(18.307038, 10)).toBeCloseTo(0.05, 6);
  });

  it("chi-square survival with df=2 equals exp(-x/2) exactly", () => {
    for (const x of [0.5, 4, 20, 60]) expect(chiSquareSurvival(x, 2)).toBeCloseTo(Math.exp(-x / 2), 12);
    expect(chiSquareSurvival(0, 5)).toBe(1);
  });

  it("normal CDF and quantile", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 14);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 6);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.8)).toBeCloseTo(0.841621, 5);
    expect(normalQuantile(0.025)).toBeCloseTo(-1.959964, 5);
  });

  it("rejects invalid arguments", () => {
    expect(() => lnGamma(0)).toThrow(RangeError);
    expect(() => regularizedBeta(0.5, 0, 1)).toThrow(RangeError);
    expect(() => normalQuantile(1)).toThrow(RangeError);
  });
});
