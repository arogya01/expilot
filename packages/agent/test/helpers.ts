import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { afterAll } from "vitest";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DecisionSchema,
  StatsReportSchema,
  type AuditEvent,
  type AuditInput,
  type AuditSink,
  type Clock,
  type Decision,
  type DecisionKind,
  type NonceSource,
  type PreregBody,
  type SampleSizeInput,
  type SampleSizePlan,
  type StatsReport,
} from "@expilot/contracts";
import { createMockLlm } from "../src/llm/mock.js";
import { createPreregDrafter } from "../src/prereg/drafter.js";
import { DEMO_HYPOTHESIS } from "../src/llm/mock.js";

export const SECRET = "test-secret-0123456789abcdef";

/** Virtual clock: sleep() advances time instead of waiting. */
export function fakeClock(startIso = "2026-11-26T10:00:00.000Z"): Clock & { set(iso: string): void; sleeps: number[] } {
  let t = Date.parse(startIso);
  const sleeps: number[] = [];
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    set: (iso: string) => {
      t = Date.parse(iso);
    },
    sleeps,
  };
}

export function seqNonces(prefix = "nonce-0000000000"): NonceSource {
  let i = 0;
  return { next: () => `${prefix}-${i++}` };
}

export const fakeStats = {
  sampleSize(input: SampleSizeInput): SampleSizePlan {
    const p1 = input.baselineRate;
    const p2 = p1 * (1 + input.mde);
    const n = Math.ceil((((1.96 + 0.8416) ** 2) * (p1 * (1 - p1) + p2 * (1 - p2))) / (p2 - p1) ** 2);
    return { method: "two-proportion-z", alpha: input.alpha ?? 0.05, power: input.power ?? 0.8, baselineRate: p1, mde: input.mde, perArm: n, total: n * ((input.treatmentArms ?? 1) + 1) };
  },
};

export function memoryAudit(): AuditSink & { events: AuditInput[] } {
  const events: AuditInput[] = [];
  return {
    events,
    async append(input: AuditInput): Promise<AuditEvent> {
      events.push(input);
      return { ...input, seq: events.length - 1, ts: "2026-11-26T10:00:00.000Z", prevHash: "0".repeat(64), hash: "1".repeat(64) };
    },
  };
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A throwaway directory, removed when the test file finishes (review minor: tests used to leak hundreds of temp dirs). */
export async function tempDir(prefix = "expilot-agent-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
}

export async function demoBody(): Promise<PreregBody> {
  const drafter = createPreregDrafter(createMockLlm(), fakeStats);
  const draft = await drafter.draft({ hypothesis: DEMO_HYPOTHESIS, scan: null, now: new Date("2026-11-26T10:00:00Z") });
  return draft.body;
}

interface ReportOpts {
  controlN?: number;
  controlConv?: number;
  variantN?: number;
  variantConv?: number;
  pBeats?: number;
  visible?: boolean;
  simulated?: boolean;
  srmP?: number | null;
  guardrailPHarm?: number;
}

export function makeReport(o: ReportOpts = {}): StatsReport {
  const cN = o.controlN ?? 2000;
  const cC = o.controlConv ?? 400;
  const vN = o.variantN ?? 2000;
  const vC = o.variantConv ?? 500;
  const visible = o.visible ?? true;
  const arm = (key: string, isControl: boolean, n: number, c: number, pBest: number | null) => ({
    variantKey: key,
    isControl,
    identities: n,
    conversions: c,
    rate: n === 0 ? null : c / n,
    posterior: { alpha: 1 + c, beta: 1 + n - c, mean: (1 + c) / (2 + n), ci95Low: Math.max(0, c / n - 0.02), ci95High: Math.min(1, c / n + 0.02) },
    pBest,
  });
  const pBeats = o.pBeats ?? 0.9731;
  const inference = { visible, hiddenReason: visible ? null : "control has 31 identities (< 50)" };
  return StatsReportSchema.parse({
    experimentKey: "checkout_cta_copy",
    computedAt: "2026-11-26T10:00:00.000Z",
    asOf: "2026-11-26T09:59:00.000Z",
    dataLabel: o.simulated ? "simulated" : "live",
    method: "beta-binomial",
    seed: 1,
    primary: {
      metricName: "Completed checkouts",
      event: "checkout_completed",
      direction: "up",
      arms: [arm("control", true, cN, cC, visible ? 1 - pBeats : null), arm("complete_secure_checkout", false, vN, vC, visible ? pBeats : null)],
      inference,
      comparisons: visible
        ? [
            {
              variantKey: "complete_secure_checkout",
              pBeatsControl: pBeats,
              relativeLift: { median: 0.2487, mean: 0.2501, ci95Low: 0.0812, ci95High: 0.4203 },
              expectedLoss: { ifShipVariant: 0.00123, ifKeepControl: 0.0214 },
            },
          ]
        : [],
    },
    guardrails: [
      {
        metricName: "Refund requests",
        event: "refund_requested",
        direction: "down",
        tolerance: 0.05,
        arms: [arm("control", true, cN, Math.round(cN * 0.02), null), arm("complete_secure_checkout", false, vN, Math.round(vN * 0.019), null)],
        inference,
        comparisons: visible
          ? [
              {
                variantKey: "complete_secure_checkout",
                pHarm: o.guardrailPHarm ?? 0.1284,
                relativeChange: { median: -0.05, mean: -0.049, ci95Low: -0.3, ci95High: 0.28 },
                breached: (o.guardrailPHarm ?? 0.1284) >= 0.95,
              },
            ]
          : [],
        breached: (o.guardrailPHarm ?? 0.1284) >= 0.95,
      },
    ],
    srm: {
      evaluated: o.srmP !== null,
      minTotalIdentities: 100,
      observed: { control: cN, complete_secure_checkout: vN },
      expectedShares: { control: 0.5, complete_secure_checkout: 0.5 },
      chiSquare: o.srmP === null ? null : 0.0,
      degreesOfFreedom: 1,
      pValue: o.srmP === undefined ? 0.8123 : o.srmP,
      flagged: o.srmP !== undefined && o.srmP !== null && o.srmP < 0.001,
      alpha: 0.001,
    },
    sample: {
      minIdentitiesPerArm: 1000,
      maxIdentitiesPerArm: 2000,
      minDurationHours: 0,
      elapsedHours: 5.5,
      arms: [
        { variantKey: "control", identities: cN, conversions: cC, fractionOfMin: Math.min(1, cN / 1000) },
        { variantKey: "complete_secure_checkout", identities: vN, conversions: vC, fractionOfMin: Math.min(1, vN / 1000) },
      ],
      minSampleReached: true,
      minDurationReached: true,
      maxSampleReached: true,
      progress: 1,
    },
    crossCheck: { status: "agree", minorTolerance: 0.05, disagreeTolerance: 0.15, rows: [], notes: [] },
  });
}

export function makeDecision(kind: DecisionKind, o: { simulated?: boolean; winner?: string } = {}): Decision {
  const winner = kind === "SHIP" ? (o.winner ?? "complete_secure_checkout") : null;
  return DecisionSchema.parse({
    kind,
    rule: { SHIP: "PRIMARY_WIN", ROLL_BACK: "GUARDRAIL_HARM", INVALID: "SRM_FAILED", INCONCLUSIVE: "MAX_SAMPLE_NO_WINNER", KEEP_RUNNING: "BELOW_MIN_SAMPLE" }[kind],
    winner,
    allowedCloseKeys: kind === "SHIP" ? [winner] : kind === "KEEP_RUNNING" ? [] : ["control"],
    recommendedRollout: kind === "SHIP" ? "variant" : kind === "KEEP_RUNNING" ? null : "control",
    reasons: [`P(beats control)=97.3% against a win threshold of 95%`],
    peekingWarning: kind === "KEEP_RUNNING",
    likelyCauses: kind === "INVALID" ? ["Assignment bug", "Bot traffic"] : [],
    terminal: kind !== "KEEP_RUNNING",
    dataLabel: o.simulated ? "simulated" : "live",
    evaluatedAt: "2026-11-26T10:00:00.000Z",
  });
}
