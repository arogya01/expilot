import { ApprovalError, type Approval, type ApprovalAction, type ApprovalGate } from "@expilot/contracts";

/**
 * Hands out each approval at most once, by action. Repeated actions (one mv_option.create per variation) need
 * one approval each; running out throws ApprovalError("missing") BEFORE anything is sent.
 */
export function createApprovalPool(approvals: readonly Approval[], expect: { gate: ApprovalGate; target: string }) {
  for (const a of approvals) {
    if (a.gate !== expect.gate) throw new ApprovalError("action_mismatch", `approval ${a.action} came from ${a.gate}, expected ${expect.gate}`);
    if (a.target !== expect.target) throw new ApprovalError("target_mismatch", `approval targets "${a.target}", expected "${expect.target}"`);
  }
  const used = new Set<number>();
  return {
    take(action: ApprovalAction): Approval {
      const i = approvals.findIndex((a, idx) => a.action === action && !used.has(idx));
      const found = i === -1 ? undefined : approvals[i];
      if (found === undefined) throw new ApprovalError("missing", `no unused approval for ${action}`);
      used.add(i);
      return found;
    },
    unused(): number {
      return approvals.length - used.size;
    },
  };
}
