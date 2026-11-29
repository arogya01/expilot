import type {
  AuditEvent,
  AuditVerification,
  CleanupResult,
  CloseDossier,
  CloseResult,
  Effect,
  ExperimentView,
  LaunchDossier,
  LaunchResult,
  Memo,
  PlanResult,
  PreflightReport,
  ReadoutRecord,
  SimulationResult,
} from "@expilot/contracts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface Health {
  ok: boolean;
  flagsmith: "mock" | "live";
  llm: "mock" | "anthropic";
  cooldownSeconds: number;
  demoHypothesis: string | null;
  /** Path of the bundled demo repo, filled in together with the demo hypothesis. */
  demoRepo: string | null;
  /** Server-side identity recorded on every approval minted here. */
  approver: string;
  gates: "console" | "cli-only";
}

const token = (): string => document.querySelector('meta[name="expilot-token"]')?.getAttribute("content") ?? "";

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "x-expilot-token": token(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(res.status, e?.code ?? "HTTP_ERROR", e?.message ?? `Request failed (${res.status})`, e?.details);
  }
  return json as T;
}

const enc = encodeURIComponent;
const x = (key: string): string => `/experiments/${enc(key)}`;

export const api = {
  health: () => request<Health>("GET", "/health"),
  list: () => request<ExperimentView[]>("GET", "/experiments"),
  get: (key: string) => request<ExperimentView>("GET", x(key)),
  plan: (input: { hypothesis: string; repoPath?: string; preset?: "demo-small" }) => request<PlanResult>("POST", "/experiments", input),
  preflight: (key: string) => request<PreflightReport>("GET", `${x(key)}/preflight`),
  launchDossier: (key: string) => request<LaunchDossier>("GET", `${x(key)}/launch-dossier`),
  launch: (key: string, input: { typedConfirmation: string }) => request<LaunchResult>("POST", `${x(key)}/launch`, input),
  simulate: (key: string, input: { users: number; effects: Effect[]; seed?: number; typedConfirmation?: string }) => request<SimulationResult>("POST", `${x(key)}/simulate`, input),
  readout: (key: string, input: { refresh: boolean }) => request<ReadoutRecord>("POST", `${x(key)}/readout`, input),
  memo: (key: string) => request<Memo>("GET", `${x(key)}/memo`),
  closeDossier: (key: string, chosen: string) => request<CloseDossier>("GET", `${x(key)}/close-dossier?chosen=${enc(chosen)}`),
  close: (key: string, input: { chosenKey: string; typedConfirmation: string; overrideReason?: string }) =>
    request<CloseResult>("POST", `${x(key)}/close`, input),
  cleanupPreview: (key: string, chosenKey: string) => request<CleanupResult>("POST", `${x(key)}/cleanup`, { chosenKey }),
  cleanupSaved: (key: string) => request<{ result: CleanupResult | null; patch: string | null }>("GET", `${x(key)}/cleanup`),
  audit: (key: string) => request<{ events: AuditEvent[]; verification: AuditVerification }>("GET", `${x(key)}/audit`),
};
