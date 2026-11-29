import { describe, expect, it } from "vitest";
import { betaPdf, densityCurves, lnGamma } from "../src/web/beta.js";
import { parseUnifiedDiff } from "../src/web/patch.js";
import { cooldownRemaining, formatDuration } from "../src/web/format.js";

describe("beta density", () => {
  it("lnGamma matches known values", () => {
    expect(lnGamma(1)).toBeCloseTo(0, 10);
    expect(lnGamma(5)).toBeCloseTo(Math.log(24), 10);
    expect(lnGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 10);
  });
  it("Beta(1,1) is uniform and Beta(2,2) peaks at 1.5", () => {
    expect(betaPdf(0.3, 1, 1)).toBeCloseTo(1, 10);
    expect(betaPdf(0.5, 2, 2)).toBeCloseTo(1.5, 10);
  });
  it("integrates to ~1 over the sampled range", () => {
    const d = densityCurves([{ key: "c", alpha: 201, beta: 801 }], 400);
    const pts = d.curves[0]!.points;
    let area = 0;
    for (let i = 1; i < pts.length; i++) area += ((pts[i]!.y + pts[i - 1]!.y) / 2) * (pts[i]!.x - pts[i - 1]!.x);
    expect(area).toBeCloseTo(1, 2);
    expect(d.yMax).toBeGreaterThan(10);
  });
  it("falls back safely with no arms", () => {
    expect(densityCurves([]).curves).toEqual([]);
  });
});

describe("unified diff parser", () => {
  const patch = [
    "diff --git a/src/a.tsx b/src/a.tsx",
    "index 111..222 100644",
    "--- a/src/a.tsx",
    "+++ b/src/a.tsx",
    "@@ -1,4 +1,3 @@",
    " keep",
    "-const x = flag === \"v\" ? 1 : 2;",
    "+const x = 1;",
    " tail",
    "-dead",
    "diff --git a/b.ts b/b.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/b.ts",
    "@@ -0,0 +1,2 @@",
    "+one",
    "+two",
    "",
  ].join("\n");
  it("splits files, counts lines and tracks line numbers", () => {
    const files = parseUnifiedDiff(patch);
    expect(files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([
      ["src/a.tsx", "modified", 1, 2],
      ["b.ts", "added", 2, 0],
    ]);
    const h = files[0]!.hunks[0]!;
    expect(h.lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
      ["ctx", 1, 1],
      ["del", 2, null],
      ["add", null, 2],
      ["ctx", 3, 3],
      ["del", 4, null],
    ]);
  });
  it("handles plain ---/+++ patches without diff --git lines and empty input", () => {
    const files = parseUnifiedDiff("--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "x.ts", added: 1, removed: 1 });
    expect(parseUnifiedDiff("")).toEqual([]);
  });
});

describe("format helpers", () => {
  it("cooldownRemaining counts down from the last refresh and floors at zero", () => {
    const at = "2026-11-27T10:00:00.000Z";
    const t = (s: number) => Date.parse(at) + s * 1000;
    expect(cooldownRemaining(at, 300, t(0))).toBe(300);
    expect(cooldownRemaining(at, 300, t(100.2))).toBe(200);
    expect(cooldownRemaining(at, 300, t(301))).toBe(0);
    expect(cooldownRemaining(null, 300, t(0))).toBe(0);
    expect(cooldownRemaining("garbage", 300, t(0))).toBe(0);
  });
  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(222)).toBe("3:42");
  });
});
