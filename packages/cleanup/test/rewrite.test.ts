import { afterAll, describe, expect, it } from "vitest";
import { CONTROL, SCRATCH, cleanupScratch, runOn, syntaxErrors, tmpRepo } from "./helpers.js";
import { generateCleanup, validatePatch, removeUnusedImports } from "../src/index.js";

afterAll(cleanupScratch);

const T = { key: "treat", value: "Treat copy" };
const C = { key: "control", value: "Control copy" };

const imp = 'import { useExperiment } from "@flagsmith/flagsmith/react";\n';

function check(text: string, name = "f.tsx"): string {
  expect(syntaxErrors(text, name), text).toEqual([]);
  return text;
}

describe("statements", () => {
  const early = `${imp}
export function Label() {
  const flag = useExperiment("k");
  if (flag?.variant === "treat") {
    return <b>new</b>;
  }
  return <i>old</i>;
}
`;

  it("early return: treatment keeps the branch and deletes the unreachable fall-through", () => {
    const { out, a } = runOn({ "f.tsx": early }, T);
    const t = check(out("f.tsx"));
    expect(t).toContain("return <b>new</b>;");
    expect(t).not.toContain("<i>old</i>");
    expect(t).not.toContain("useExperiment");
    expect(t).not.toMatch(/\n\n}\n/);
    expect(a.callSites.map((s) => s.kind)).toContain("if_else");
  });

  it("early return: control drops the dead branch and keeps the fall-through", () => {
    const { out } = runOn({ "f.tsx": early }, C);
    const t = check(out("f.tsx"));
    expect(t).toContain("return <i>old</i>;");
    expect(t).not.toContain("<b>new</b>");
    expect(t).not.toContain("if (");
  });

  const chain = `${imp}
export function run(other: boolean, log: (s: string) => void) {
  const flag = useExperiment("k");
  if (other) {
    log("other");
  } else if (flag?.variant === "treat") {
    log("treat");
    log("more");
  } else {
    log("control");
  }
}
`;

  it("else-if chain: treatment keeps the arm as the else block", () => {
    const t = check(runOn({ "f.tsx": chain }, T).out("f.tsx"));
    expect(t).toMatch(/} else {\n\s+log\("treat"\);\n\s+log\("more"\);\n\s+}/);
    expect(t).not.toContain('log("control")');
  });

  it("else-if chain: control keeps only the final else", () => {
    const t = check(runOn({ "f.tsx": chain }, C).out("f.tsx"));
    expect(t).toMatch(/} else {\n\s+log\("control"\);\n\s+}/);
    expect(t).not.toContain('log("treat")');
  });

  it("drops a dangling `else if` with no else when it is dead", () => {
    const src = `${imp}
export function run(other: boolean, log: (s: string) => void) {
  const flag = useExperiment("k");
  if (other) {
    log("other");
  } else if (flag?.variant === "treat") {
    log("treat");
  }
}
`;
    const t = check(runOn({ "f.tsx": src }, C).out("f.tsx"));
    expect(t).toContain('if (other) {\n    log("other");\n  }');
    expect(t).not.toContain("else");
  });

  it("expression statements: `cond && call()` becomes the call or disappears", () => {
    const src = `${imp}
export function run(track: () => void, other: () => void) {
  const flag = useExperiment("k");
  flag?.variant === "treat" && track();
  other();
}
`;
    expect(check(runOn({ "f.tsx": src }, T).out("f.tsx"))).toContain("  track();\n  other();");
    const c = check(runOn({ "f.tsx": src }, C).out("f.tsx"));
    expect(c).not.toContain("track()");
    expect(c).toContain("  other();");
  });

  it("switch: fallthrough groups, break stripping, default and no-match", () => {
    const src = `${imp}
export function run(a: () => void, b: () => void, c: () => void) {
  const flag = useExperiment("k");
  switch (flag?.variant) {
    case "other":
    case "treat":
      a();
      b();
      break;
    case "control":
      c();
      break;
  }
}
`;
    expect(check(runOn({ "f.tsx": src }, T).out("f.tsx"))).toContain("  a();\n  b();\n}");
    const c = check(runOn({ "f.tsx": src }, C).out("f.tsx"));
    expect(c).toContain("  c();\n}");
    expect(c).not.toContain("a()");
    const none = check(runOn({ "f.tsx": src.replace('case "control"', 'case "nope"') }, C).out("f.tsx"));
    expect(none).not.toContain("switch");
    expect(none).not.toContain("c()");
  });

  it("switch: block-scoped declarations or a loose break are reported, never guessed", () => {
    const withConst = `${imp}
export function run() {
  const flag = useExperiment("k");
  switch (flag?.variant) {
    case "treat": {
      const x = 1;
      return x;
    }
    default:
      return 2;
  }
}
`;
    const loose = `${imp}
export function run(x: boolean, a: () => void) {
  const flag = useExperiment("k");
  switch (flag?.variant) {
    case "treat":
      if (x) {
        break;
      }
      a();
      break;
    default:
      break;
  }
}
`;
    const { a: lexical } = runOn({ "f.tsx": loose }, T);
    expect(lexical.callSites.find((s) => s.kind === "switch")?.action).toBe("manual");
    expect(lexical.warnings.join("\n")).toContain("switch");
    const { out } = runOn({ "f.tsx": withConst }, T);
    check(out("f.tsx"));
  });
});

describe("expressions", () => {
  it("inline reads: hook and awaited SDK call", () => {
    const src = `${imp}
export async function run(client: any) {
  const a = useExperiment("k")?.variant === "treat" ? "A" : "B";
  const b = (await client.getExperimentFlag("k", "u")).value;
  const c = (await client.getExperimentFlag("k", "u")) as { variant?: string };
  return [a, b, c.variant];
}
`;
    const { out, a } = runOn({ "f.tsx": src }, T);
    const t = check(out("f.tsx"));
    expect(t).toContain('return ["A", "Treat copy", "treat"];');
    expect(t).not.toContain("getExperimentFlag");
    expect(t).not.toContain("useExperiment");
    expect(a.callSites.filter((s) => s.action === "manual")).toEqual([]);
    expect(a.callSites.filter((s) => s.kind === "getExperimentFlag")).toHaveLength(2);
  });

  it("derived aliases propagate (including shorthand properties) and the declarations vanish", () => {
    const src = `${imp}
export function run(track: (p: object) => void) {
  const flag = useExperiment("k");
  const variant = flag?.variant ?? "control";
  const isTreat = variant === "treat";
  const copy = isTreat ? "yes" : "no";
  track({ variant, isTreat, copy });
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain('track({ variant: "treat", isTreat: true, copy: "yes" });');
    expect(t).not.toContain("const variant");
    expect(t).not.toContain("const copy");
    const c = check(runOn({ "f.tsx": src }, C).out("f.tsx"));
    expect(c).toContain('track({ variant: "control", isTreat: false, copy: "no" });');
  });

  it("an exported alias is kept (other files may import it) with the literal substituted", () => {
    const src = `${imp}
const flag = useExperiment("k");
export const isTreat = flag?.variant === "treat";
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain("export const isTreat = true;");
    expect(t).not.toContain("useExperiment");
  });

  it("an alias used in a type query is kept rather than dangling", () => {
    const src = `${imp}
export function run() {
  const flag = useExperiment("k");
  const v = flag?.variant ?? "control";
  const copy: typeof v = v;
  return copy;
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain('const v = "treat";');
    expect(t).toContain("typeof v");
  });

  it("resolves constants for comparisons (const identifiers and `as const` maps)", () => {
    const src = `${imp}
const TREAT = "treat";
const KEYS = { treat: "treat", control: "control" } as const;
export function run(a: () => void, b: () => void) {
  const flag = useExperiment("k");
  if (flag?.variant === TREAT) a();
  if (flag?.variant === KEYS.control) b();
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain("  a();");
    expect(t).not.toContain("b()");
    expect(t).toContain('const TREAT = "treat";');
  });

  it("preserves precedence when a conditional is replaced inside a larger expression", () => {
    const src = `${imp}
export function run(a: number, b: number, c: number) {
  const flag = useExperiment("k");
  const x = (flag?.variant === "treat" ? a + b : c) * 2;
  const f = () => (flag?.variant === "treat" ? { n: a } : { n: b });
  return [x, f];
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain("const x = (a + b) * 2;");
    expect(t).toContain("const f = () => ({ n: a });");
  });

  it("numeric and boolean values fold too", () => {
    const src = `${imp}
export function run() {
  const flag = useExperiment("k");
  if (flag?.value) return flag.value === 3 ? "three" : "other";
  return "off";
}
`;
    const t = check(runOn({ "f.tsx": src }, { key: "treat", value: 3 }).out("f.tsx"));
    expect(t).toContain('return "three";');
    expect(t).not.toContain('"off"');
    const f = check(runOn({ "f.tsx": src }, { key: "treat", value: false }).out("f.tsx"));
    expect(f).toContain('return "off";');
    expect(f).not.toContain("three");
  });

  it("keeps single-quote style", () => {
    const src = `${imp.replace(/"/g, "'")}
export function run() {
  const flag = useExperiment('k');
  const variant = flag?.variant;
  return [variant, 'x', 'y'];
}
`;
    expect(check(runOn({ "f.tsx": src }, T).out("f.tsx"))).toContain("return ['treat', 'x', 'y'];");
  });

  it("JSX: text that would change layout is left in braces, safe text is inlined", () => {
    const src = `${imp}
export function View() {
  const flag = useExperiment("k");
  return (
    <div>
      Price:
      {flag?.variant === "treat" ? "5" : "6"}
      <span>{flag?.variant === "treat" ? "Big & bold" : "small"}</span>
      {flag?.variant === "treat" ? <a>link</a> : null}
      {flag?.variant === "treat" && (
        <section>
          <p>Only for treatment</p>
        </section>
      )}
    </div>
  );
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain('Price:\n      {"5"}');
    expect(t).toContain('<span>{"Big & bold"}</span>');
    expect(t).toContain("<a>link</a>");
    expect(t).toContain("      <section>\n        <p>Only for treatment</p>\n      </section>");
    const c = check(runOn({ "f.tsx": src }, C).out("f.tsx"));
    expect(c).toContain('Price:\n      {"6"}');
    expect(c).toContain("<span>small</span>");
    expect(c).not.toContain("<a>");
    expect(c).not.toContain("section");
  });
});

describe("never guess: sites that cannot be rewritten safely", () => {
  const cases: [string, string, RegExp][] = [
    ["flag passed along", 'const flag = useExperiment("k");\n  log(flag);\n  return flag?.variant;', /used on line \d+ other than as \.variant\/\.value/],
    ["null check", 'const flag = useExperiment("k");\n  if (flag) return flag.variant;\n  return null;', /used on line \d+/],
    ["enabled read", 'const flag = useExperiment("k");\n  return flag?.enabled && flag.variant;', /used on line \d+/],
    ["destructured", 'const { variant } = useExperiment("k") ?? {};\n  return variant;', /used as a value|destructured/],
    ["returned", 'return useExperiment("k");', /used as a value/],
    ["reassignment target", 'const flag = useExperiment("k");\n  flag.variant = "x";\n  return flag.value;', /used on line \d+/],
  ];
  for (const [name, body, re] of cases) {
    it(`${name}: file is left byte for byte and the site is reported`, () => {
      const src = `${imp}declare function log(x: unknown): void;\nexport function run() {\n  ${body}\n}\n`;
      const { a, out } = runOn({ "f.tsx": src }, T);
      expect(out("f.tsx")).toBe(src);
      expect(a.patch).toBe("");
      const manual = a.callSites.filter((s) => s.action === "manual");
      expect(manual).toHaveLength(1);
      expect(manual[0]?.note).toMatch(re);
      expect(a.warnings[0]).toContain("f.tsx:");
    });
  }

  it("a safe binding is rewritten while an unsafe one in the same file is left alone", () => {
    const src = `${imp}declare function log(x: unknown): void;
export function good() {
  const flag = useExperiment("k");
  return flag?.variant === "treat" ? 1 : 2;
}
export function bad() {
  const flag = useExperiment("k");
  log(flag);
  return flag?.variant === "treat" ? 1 : 2;
}
`;
    const { out, a } = runOn({ "f.tsx": src }, T);
    const t = check(out("f.tsx"));
    expect(t).toContain("export function good() {\n  return 1;\n}");
    expect(t).toContain('log(flag);\n  return flag?.variant === "treat" ? 1 : 2;');
    expect(t).toContain("useExperiment");
    expect(a.callSites.filter((s) => s.kind === "useExperiment").map((s) => s.action)).toEqual(["collapse", "manual"]);
  });

  it("a dynamic flag name is reported as unsupported and nothing is changed", () => {
    const src = `${imp}export function run(name: string) {\n  const flag = useExperiment(name);\n  return flag?.variant;\n}\n`;
    const { a, out } = runOn({ "f.tsx": src }, T);
    expect(out("f.tsx")).toBe(src);
    expect(a.callSites).toMatchObject([{ kind: "unsupported", action: "manual" }]);
  });

  it("other flags with the same call shape are ignored", () => {
    const src = `${imp}export function run() {\n  const flag = useExperiment("other_flag");\n  return flag?.variant === "treat" ? 1 : 2;\n}\n`;
    const { a } = runOn({ "f.tsx": src }, T);
    expect(a.callSites).toEqual([]);
    expect(a.patch).toBe("");
  });

  it("warns about leftover mentions of the flag key and the other variations", () => {
    const { a } = runOn(
      {
        "f.tsx": `${imp}export function run() {\n  const flag = useExperiment("k");\n  return flag?.variant === "treat" ? 1 : 2;\n}\n`,
        "types.ts": 'export type Variant = "control" | "treat";\nexport const FLAG = "k";\n',
      },
      C,
    );
    expect(a.warnings).toEqual([
      'types.ts:1: still mentions "treat" after cleanup; review it by hand (shared types, props, tests or other files can depend on it)',
      'types.ts:2: still mentions "k" after cleanup; review it by hand (shared types, props, tests or other files can depend on it)',
    ]);
  });

  it("does not warn about the chosen key it wrote itself", () => {
    const { a } = runOn({ "f.tsx": `${imp}export const v = useExperiment("k")?.variant;\n` }, T);
    expect(a.warnings).toEqual([]);
  });
});

describe("imports", () => {
  it("removes only the imports the cleanup orphaned and keeps pre-existing unused ones", () => {
    const src = `import React, { useState } from "react";
import { useExperiment, useFlags } from "@flagsmith/flagsmith/react";
import { unusedBefore } from "./nowhere";

export function run() {
  const flag = useExperiment("k");
  const [n] = useState(0);
  return [React.version, n, flag?.variant];
}
`;
    const t = check(runOn({ "f.tsx": src }, T).out("f.tsx"));
    expect(t).toContain('import { useFlags } from "@flagsmith/flagsmith/react";');
    expect(t).toContain('import { unusedBefore } from "./nowhere";');
    expect(t).toContain('import React, { useState } from "react";');
  });

  it("removeUnusedImports handles default+named, multi-line and whole-line removal", () => {
    const original = `import A, { b, c } from "x";
import {
  d,
  e,
} from "y";
import f from "z";
use(A, b, c, d, e, f);
`;
    const updated = original.replace("use(A, b, c, d, e, f);", "use(c, e);");
    const r = removeUnusedImports(original, updated, "m.ts");
    expect(r.text).toBe(`import { c } from "x";
import {
  e,
} from "y";
use(c, e);
`);
    expect(r.removed.sort()).toEqual(["A", "b", "d", "f"]);
    expect(removeUnusedImports(original, original, "m.ts")).toEqual({ text: original, removed: [] });
  });
});

describe("files and encodings", () => {
  it("keeps CRLF line endings and still yields a patch git can apply", () => {
    const src = `${imp}
export function Label() {
  const flag = useExperiment("k");
  if (flag?.variant === "treat") {
    return <b>new</b>;
  }
  return <i>old</i>;
}
`.replace(/\n/g, "\r\n");
    const dir = tmpRepo({ "f.tsx": src });
    const a = generateCleanup(dir, "k", T, ["control", "treat"]);
    const updated = a.outcomes[0]?.updated ?? "";
    expect(updated).toContain("return <b>new</b>;");
    expect(updated.replace(/\r\n/g, "")).not.toContain("\n");
    expect(validatePatch(a.repoRoot, a.patch, { tmpDir: SCRATCH }).gitApplyCheck.ok).toBe(true);
  });

  it("an empty repo or a repo without the experiment yields an empty patch", () => {
    const { a } = runOn({ "x.ts": "export const x = 1;\n" }, CONTROL);
    expect(a.patch).toBe("");
    expect(a.callSites).toEqual([]);
  });

  it("works on plain JavaScript files", () => {
    const { out } = runOn(
      { "f.js": 'import { useExperiment } from "@flagsmith/flagsmith/react";\nexport function f() {\n  const flag = useExperiment("k");\n  return flag.variant === "treat" ? "a" : "b";\n}\n' },
      T,
    );
    expect(out("f.js")).toBe('export function f() {\n  return "a";\n}\n');
  });
});

describe("validatePatch", () => {
  const tsconfig = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler" }, include: ["src"] });

  it("fails git apply --check when the patch does not match the repo and skips the typecheck", () => {
    const dir = tmpRepo({ "tsconfig.json": tsconfig, "src/a.ts": "export const a = 1;\n" });
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 2;\n+export const a = 3;\n";
    const v = validatePatch(dir, patch, { tmpDir: SCRATCH });
    expect(v.gitApplyCheck.ok).toBe(false);
    expect(v.typecheck).toMatchObject({ ok: false, skipped: true });
  });

  it("fails the typecheck when the patch introduces a type error, but not for pre-existing ones", () => {
    const dir = tmpRepo({ "tsconfig.json": tsconfig, "src/a.ts": "export const a: number = 1;\n", "src/old.ts": 'export const old: number = "already broken";\n' });
    const bad = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a: number = 1;\n+export const a: number = \"x\";\n";
    const v = validatePatch(dir, bad, { tmpDir: SCRATCH });
    expect(v.gitApplyCheck.ok).toBe(true);
    expect(v.typecheck.ok).toBe(false);
    expect(v.typecheck.output).toContain("src/a.ts");
    expect(v.typecheck.output).not.toContain("old.ts");
    const good = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a: number = 1;\n+export const a: number = 2;\n";
    const ok = validatePatch(dir, good, { tmpDir: SCRATCH });
    expect(ok.typecheck).toMatchObject({ ok: true, skipped: false });
    expect(ok.typecheck.output).toContain("1 pre-existing");
  });

  it("skips the typecheck when the repo has no tsconfig and never modifies the repo", () => {
    const dir = tmpRepo({ "a.js": "export const a = 1;\n" });
    const patch = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n";
    const v = validatePatch(dir, patch, { tmpDir: SCRATCH });
    expect(v.gitApplyCheck.ok).toBe(true);
    expect(v.typecheck).toMatchObject({ ok: true, skipped: true });
    expect(v.typecheck.output).toContain("no tsconfig");
    expect(generateCleanup(dir, "k", C).patch).toBe("");
  });
});

describe("String() around the flag value", () => {
  const src = (prefix = "") => `${imp}${prefix}
export function Cta() {
  const flag = useExperiment("k");
  return <b>{String(flag?.value)}</b>;
}
`;

  it("folds the global String(flag.value) to the plain literal", () => {
    const { out } = runOn({ "f.tsx": src() }, T);
    const t = check(out("f.tsx"));
    expect(t).toContain("<b>Treat copy</b>");
    expect(t).not.toContain("String(");
  });

  it("leaves a locally shadowed String() call in place", () => {
    const { out } = runOn({ "f.tsx": src('const String = (x: unknown) => `[${x}]`;\n') }, T);
    const t = check(out("f.tsx"));
    expect(t).toContain('String("Treat copy")');
  });
});
