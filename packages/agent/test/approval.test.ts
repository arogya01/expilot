import { describe, expect, it } from "vitest";
import { ApprovalError, type Approval, type ApprovalAction, type GateRequest } from "@expilot/contracts";
import { createApprovalGuard, createApprovalIssuer, signApproval } from "../src/approval/approval.js";
import { fakeClock, memoryAudit, seqNonces, SECRET } from "./helpers.js";

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

function gate1(actions: ApprovalAction[] = ["feature.create", "experiment.start"]): GateRequest {
  return {
    gate: "gate1_launch",
    actions,
    target: "checkout_cta_copy",
    preregHash: HASH,
    expectedConfirmation: "checkout_cta_copy",
    acceptedConfirmations: ["checkout_cta_copy"],
    summary: [],
  };
}

function gate2(): GateRequest {
  return {
    gate: "gate2_close",
    actions: ["experiment.complete"],
    target: "checkout_cta_copy",
    preregHash: HASH,
    expectedConfirmation: "complete_secure_checkout",
    acceptedConfirmations: ["complete_secure_checkout", "control"],
    summary: [],
  };
}

function setup() {
  const clock = fakeClock();
  const audit = memoryAudit();
  const issuer = createApprovalIssuer(SECRET, clock, seqNonces());
  const guard = createApprovalGuard(SECRET, audit);
  return { clock, audit, issuer, guard };
}

const issue1 = (issuer: ReturnType<typeof setup>["issuer"], request = gate1()) =>
  issuer.issue({ request, typedConfirmation: "checkout_cta_copy", approvedBy: "arogya", channel: "cli" });

const expectation = (action: ApprovalAction, preregHash = HASH, target = "checkout_cta_copy") => ({ action, target, preregHash });

function reason(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApprovalError) return e.reason;
    throw e;
  }
  return "no error";
}

describe("approval issuer", () => {
  it("mints one signed approval per gate action, each with its own nonce", () => {
    const { issuer } = setup();
    const approvals = issue1(issuer);
    expect(approvals.map((a) => a.action)).toEqual(["feature.create", "experiment.start"]);
    expect(new Set(approvals.map((a) => a.nonce)).size).toBe(2);
    expect(approvals[0]).toMatchObject({ target: "checkout_cta_copy", preregHash: HASH, gate: "gate1_launch", channel: "cli", approvedBy: "arogya", ttlSeconds: 600 });
    expect(approvals[0]?.signature).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses wrong, differently-cased, or whitespace-padded confirmation text", () => {
    const { issuer } = setup();
    for (const typed of ["checkout_cta", "Checkout_CTA_copy", " checkout_cta_copy", "checkout_cta_copy "]) {
      expect(() => issuer.issue({ request: gate1(), typedConfirmation: typed, approvedBy: "arogya", channel: "cli" })).toThrowError(ApprovalError);
    }
  });

  it("refuses agent-like approver identities and short secrets", () => {
    const { issuer } = setup();
    for (const who of ["agent", "LLM", "Claude", " ", "system"]) {
      expect(() => issuer.issue({ request: gate1(), typedConfirmation: "checkout_cta_copy", approvedBy: who, channel: "console" })).toThrowError(ApprovalError);
    }
    expect(() => createApprovalIssuer("short", fakeClock(), seqNonces())).toThrow(/at least/);
    expect(() => createApprovalGuard("short", memoryAudit())).toThrow(/at least/);
  });

  it("gate 2: the recommended key needs no override; any other accepted key requires a reason that is signed in", () => {
    const { issuer, guard, clock } = setup();
    const ok = issuer.issue({ request: gate2(), typedConfirmation: "complete_secure_checkout", approvedBy: "arogya", channel: "cli" });
    expect(ok[0]?.overrideReason).toBeUndefined();

    expect(() => issuer.issue({ request: gate2(), typedConfirmation: "control", approvedBy: "arogya", channel: "cli" })).toThrow(/override reason is required/);
    expect(() => issuer.issue({ request: gate2(), typedConfirmation: "control", approvedBy: "arogya", channel: "cli", overrideReason: "   " })).toThrow(/must not be empty/);

    const [ov] = issuer.issue({ request: gate2(), typedConfirmation: "control", approvedBy: "arogya", channel: "cli", overrideReason: "  legal asked us to hold  " });
    expect(ov?.overrideReason).toBe("legal asked us to hold");
    // The reason is bound by the signature: editing it invalidates the approval.
    const tampered = { ...(ov as Approval), overrideReason: "different" };
    expect(reason(() => guard.consume(tampered, expectation("experiment.complete"), clock))).toBe("bad_signature");
    expect(reason(() => guard.consume(ov, expectation("experiment.complete"), clock))).toBe("no error");
  });

  it("calls onIssue with the minted approvals", () => {
    const seen: number[] = [];
    const issuer = createApprovalIssuer(SECRET, fakeClock(), seqNonces(), { onIssue: (a) => seen.push(a.length), ttlSeconds: 30 });
    const out = issue1(issuer);
    expect(seen).toEqual([2]);
    expect(out[0]?.ttlSeconds).toBe(30);
  });
});

describe("approval guard", () => {
  it("accepts a valid approval exactly once (single-use nonce)", async () => {
    const { issuer, guard, clock, audit } = setup();
    const [a] = issue1(issuer);
    expect(reason(() => guard.consume(a, expectation("feature.create"), clock))).toBe("no error");
    expect(reason(() => guard.consume(a, expectation("feature.create"), clock))).toBe("nonce_reused");
    await guard.flush();
    expect(audit.events.map((e) => e.type)).toEqual(["approval.granted", "approval.rejected"]);
    expect(audit.events[0]?.data).toMatchObject({ stage: "consumed", action: "feature.create", gate: "gate1_launch", approvedBy: "arogya" });
    expect(audit.events[1]?.data).toMatchObject({ reason: "nonce_reused" });
  });

  it("rejects missing, wrong-action, wrong-target and wrong-prereg-hash approvals without burning the nonce", () => {
    const { issuer, guard, clock } = setup();
    const [a] = issue1(issuer);
    expect(reason(() => guard.consume(undefined, expectation("feature.create"), clock))).toBe("missing");
    expect(reason(() => guard.consume(a, expectation("experiment.start"), clock))).toBe("action_mismatch");
    expect(reason(() => guard.consume(a, expectation("feature.create", HASH, "other_exp"), clock))).toBe("target_mismatch");
    expect(reason(() => guard.consume(a, expectation("feature.create", OTHER_HASH), clock))).toBe("prereg_hash_mismatch");
    expect(reason(() => guard.consume(a, expectation("feature.create"), clock))).toBe("no error");
  });

  it("rejects tampered fields, forged signatures, and approvals signed with another secret", () => {
    const { issuer, guard, clock } = setup();
    const [a] = issue1(issuer);
    const approval = a as Approval;
    expect(reason(() => guard.consume({ ...approval, ttlSeconds: 999999 }, expectation("feature.create"), clock))).toBe("bad_signature");
    expect(reason(() => guard.consume({ ...approval, approvedBy: "mallory" }, expectation("feature.create"), clock))).toBe("bad_signature");
    expect(reason(() => guard.consume({ ...approval, signature: "0".repeat(64) }, expectation("feature.create"), clock))).toBe("bad_signature");

    const { nonce: _n, signature: _s, ...rest } = approval;
    const forged = { ...rest, nonce: "forged-nonce-123456", signature: "" };
    forged.signature = signApproval("a-different-secret-0123456789", { ...rest, nonce: forged.nonce });
    expect(reason(() => guard.consume(forged as Approval, expectation("feature.create"), clock))).toBe("bad_signature");
    expect(reason(() => guard.consume({ nonce: "x" } as unknown as Approval, expectation("feature.create"), clock))).toBe("bad_signature");
  });

  it("expires approvals after their TTL using the injected clock", () => {
    const { issuer, guard, clock } = setup();
    const [a, b] = issue1(issuer);
    clock.set("2026-11-26T10:10:00.000Z"); // exactly 600s: still valid
    expect(reason(() => guard.consume(a, expectation("feature.create"), clock))).toBe("no error");
    clock.set("2026-11-26T10:10:01.000Z");
    expect(reason(() => guard.consume(b, expectation("experiment.start"), clock))).toBe("expired");
  });

  it("never writes the approval signature into the audit log", async () => {
    const { issuer, guard, clock, audit } = setup();
    const [a] = issue1(issuer);
    guard.consume(a, expectation("feature.create"), clock);
    reason(() => guard.consume({ ...(a as Approval), approvedBy: "x" }, expectation("feature.create"), clock));
    await guard.flush();
    expect(JSON.stringify(audit.events)).not.toContain((a as Approval).signature);
  });

  it("surfaces audit-sink failures from flush() instead of swallowing them", async () => {
    const clock = fakeClock();
    const issuer = createApprovalIssuer(SECRET, clock, seqNonces());
    const guard = createApprovalGuard(SECRET, { append: async () => Promise.reject(new Error("disk full")) });
    const [a] = issue1(issuer);
    guard.consume(a, expectation("feature.create"), clock);
    await expect(guard.flush()).rejects.toThrow("disk full");
    await expect(guard.flush()).resolves.toBeUndefined();
  });
});
