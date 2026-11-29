import {
  nowIso,
  type Clock,
  type FlagsmithAdmin,
  type PreflightCheck,
  type PreflightReport,
  type PreregBody,
  type RepoScan,
} from "@expilot/contracts";
import { checkEventsUrl, checkWarehouse, metricSpecs, mvOptionMismatches } from "@expilot/flagsmith";

export interface PreflightInput {
  prereg: PreregBody;
  /** Scan of the target repo; null when the experiment has no repo (code checks are then skipped). */
  scan: RepoScan | null;
  /** Read-only Flagsmith access. Nothing here mutates. */
  admin: FlagsmithAdmin;
  clock: Clock;
  /** Experiment id ExPilot already launched (state.flagsmith.experimentId), if any. */
  knownExperimentId: number | null;
  /** True when the API is self-hosted, so events must go to <host>/api/ and not default to Flagsmith Cloud. */
  selfHosted: boolean;
}

const check = (c: Omit<PreflightCheck, "evidence" | "remediation"> & { evidence?: string[]; remediation?: string | null }): PreflightCheck => ({
  evidence: [],
  remediation: null,
  ...c,
});

const skipNoRepo = (id: PreflightCheck["id"], title: string): PreflightCheck =>
  check({ id, title, status: "skip", blocking: false, detail: "no target repo was given to `plan --repo`; code checks skipped" });

async function warehouseCheck(admin: FlagsmithAdmin, selfHosted: boolean): Promise<PreflightCheck> {
  const title = "Warehouse connection present and connected";
  try {
    const w = await checkWarehouse(admin);
    if (w.ok && selfHosted && !w.flagsmithDatabase) {
      // Source: SDKExperimentationEventsView.post raises NotFound("This environment does not store events in Flagsmith.") unless
      // the connection is the Flagsmith-database mode, so events sent to <host>/api/ are rejected and the SDK drops them silently.
      return check({
        id: "warehouse_connection",
        title,
        status: "warn",
        blocking: false,
        detail: `${w.detail}, but it is not the Flagsmith-database mode (config.source = "flagsmith_database"). The self-hosted <host>/api/ events endpoint only accepts events in that mode, so events sent there will be rejected (404) and dropped by the SDK`,
        remediation: "Either use a postgres connection with config {\"source\":\"flagsmith_database\"}, or point eventProcessorConfig.eventsApiUrl at your ingestion-server URL.",
      });
    }
    if (w.ok) return check({ id: "warehouse_connection", title, status: "pass", blocking: true, detail: w.detail });
    return check({
      id: "warehouse_connection",
      title,
      status: "fail",
      blocking: true,
      detail: w.detail,
      remediation:
        w.status === "forbidden"
          ? "Set EXPERIMENTATION_ENABLED=true on the Flagsmith server and use an environment-admin API key."
          : 'Create a warehouse connection of type postgres with config {"source":"flagsmith_database"} (self-hosted) or connect your warehouse in the dashboard.',
    });
  } catch (e) {
    return check({
      id: "warehouse_connection",
      title,
      status: "fail",
      blocking: true,
      detail: `could not read warehouse connections: ${e instanceof Error ? e.message : String(e)}`,
      remediation: "Check FLAGSMITH_API_URL, the org API key and the project/environment ids.",
    });
  }
}

function sdkCheck(scan: RepoScan | null): PreflightCheck {
  const title = "Flagsmith SDK versions support experiments";
  if (!scan) return skipNoRepo("sdk_version", title);
  if (scan.sdks.length === 0) {
    return check({ id: "sdk_version", title, status: "warn", blocking: false, detail: "no Flagsmith SDK dependency found in the repo manifests; cannot verify versions" });
  }
  const bad = scan.sdks.filter((s) => !s.meetsMinimum);
  if (bad.length > 0) {
    return check({
      id: "sdk_version",
      title,
      status: "fail",
      blocking: true,
      detail: bad.map((s) => `${s.name} ${s.resolved ?? s.declared} (${s.file}) is below the experimentation minimum`).join("; "),
      remediation: "Upgrade to @flagsmith/flagsmith >= 12.4.0, @flagsmith/nodejs >= 9.1.0 or flagsmith (Python) >= 6.3.0. The npm package `flagsmith` is the legacy client and has no experiments.",
      evidence: bad.map((s) => s.file),
    });
  }
  return check({
    id: "sdk_version",
    title,
    status: "pass",
    blocking: true,
    detail: scan.sdks.map((s) => `${s.name} ${s.resolved ?? s.declared}`).join(", "),
    evidence: scan.sdks.map((s) => s.file),
  });
}

function eventsUrlCheck(scan: RepoScan | null, selfHosted: boolean): PreflightCheck {
  const title = "Events URL is /api/ (not /api/v1/)";
  if (!scan) return skipNoRepo("events_url", title);
  if (scan.eventsUrls.length === 0) {
    return check({
      id: "events_url",
      title,
      status: "warn",
      blocking: false,
      detail: selfHosted
        ? "no eventsApiUrl option found in code: the SDKs default to Flagsmith Cloud, so events from a self-hosted API would be silently lost"
        : "no eventsApiUrl option found in code (SDK default is the Flagsmith Cloud events endpoint)",
      remediation: selfHosted ? "Set eventProcessorConfig.eventsApiUrl to '<host>/api/'." : null,
    });
  }
  const failures: string[] = [];
  const warnings: string[] = [];
  const evidence: string[] = [];
  let remediation: string | null = null;
  for (const u of scan.eventsUrls) {
    const where = `${u.file}:${u.line}`;
    evidence.push(where);
    if (u.value === null) {
      warnings.push(`${where}: value is ${u.envVar ? `read from ${u.envVar}` : "not statically resolvable"}; make sure it ends with /api/`);
      continue;
    }
    const res = checkEventsUrl(u.value);
    if (!res.ok) {
      failures.push(`${where}: ${res.message}`);
      remediation = res.suggested ? `Use ${res.suggested}` : "Use '<host>/api/'.";
    } else if (selfHosted && /events\.api\.flagsmith\.com/.test(u.value)) {
      warnings.push(`${where}: events go to Flagsmith Cloud but the API is self-hosted`);
    }
  }
  if (failures.length > 0) return check({ id: "events_url", title, status: "fail", blocking: true, detail: failures.join("; "), remediation, evidence });
  if (warnings.length > 0) return check({ id: "events_url", title, status: "warn", blocking: true, detail: warnings.join("; "), evidence });
  return check({ id: "events_url", title, status: "pass", blocking: true, detail: "every statically known events URL ends with /api/", evidence });
}

function flagUsedCheck(body: PreregBody, scan: RepoScan | null): PreflightCheck {
  const title = "Flag is used in code";
  if (!scan) return skipNoRepo("flag_used_in_code", title);
  const uses = scan.flagUsages.filter((u) => u.flagKey === body.flagKey);
  if (uses.length === 0) {
    return check({
      id: "flag_used_in_code",
      title,
      status: "warn",
      blocking: false,
      detail: `no call site for flag "${body.flagKey}" found in the repo; no identity can be exposed until code reads it`,
      remediation: "Read the flag with getExperimentFlag / useExperiment where the behaviour differs.",
    });
  }
  return check({ id: "flag_used_in_code", title, status: "pass", blocking: false, detail: `${uses.length} call site(s)`, evidence: uses.map((u) => `${u.file}:${u.line} ${u.call}`) });
}

function variationKeysCheck(body: PreregBody, scan: RepoScan | null): PreflightCheck {
  const title = "Variation keys used in code match the pre-registration";
  if (!scan) return skipNoRepo("variation_keys_match", title);
  const allowed = new Set(["control", ...body.variations.map((v) => v.key)]);
  const uses = scan.flagUsages.filter((u) => u.flagKey === body.flagKey);
  const unknown = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const u of uses) {
    for (const lit of u.variationLiterals) {
      if (allowed.has(lit)) seen.add(lit);
      else unknown.set(lit, [...(unknown.get(lit) ?? []), `${u.file}:${u.line}`]);
    }
  }
  if (unknown.size > 0) {
    return check({
      id: "variation_keys_match",
      title,
      status: "fail",
      blocking: true,
      detail: `code compares "${body.flagKey}" with ${[...unknown.keys()].map((k) => JSON.stringify(k)).join(", ")}, which is not one of: ${[...allowed].join(", ")}`,
      remediation: "Rename the variation in the pre-registration (amend) or in code so the keys are identical; exposures are recorded by variant key.",
      evidence: [...unknown.values()].flat(),
    });
  }
  if (seen.size === 0) {
    return check({ id: "variation_keys_match", title, status: "warn", blocking: false, detail: "no variation key literal found next to the flag call sites; cannot cross-check", evidence: uses.map((u) => `${u.file}:${u.line}`) });
  }
  return check({ id: "variation_keys_match", title, status: "pass", blocking: true, detail: `code uses: ${[...seen].join(", ")}` });
}

function metricEventsCheck(body: PreregBody, scan: RepoScan | null): PreflightCheck {
  const title = "Metric events are tracked in code";
  if (!scan) return skipNoRepo("metric_events_tracked", title);
  const tracked = new Set(scan.trackedEvents.map((t) => t.event));
  const lower = new Map(scan.trackedEvents.map((t) => [t.event.toLowerCase(), t.event]));
  const missing: string[] = [];
  const evidence: string[] = [];
  for (const spec of metricSpecs(body)) {
    if (tracked.has(spec.event)) {
      const at = scan.trackedEvents.find((t) => t.event === spec.event);
      if (at) evidence.push(`${spec.event} at ${at.file}:${at.line}`);
    } else {
      const near = lower.get(spec.event.toLowerCase());
      missing.push(`${spec.role} event "${spec.event}"${near ? ` (code has "${near}": event names are case-sensitive)` : ""}`);
    }
  }
  if (missing.length > 0) {
    return check({
      id: "metric_events_tracked",
      title,
      status: "fail",
      blocking: true,
      detail: `not found in any trackEvent call: ${missing.join("; ")}`,
      remediation: "Add trackEvent(<event>, { identifier }) where the outcome happens, or amend the metric event name.",
      evidence,
    });
  }
  return check({ id: "metric_events_tracked", title, status: "pass", blocking: true, detail: "every primary and guardrail event has a trackEvent call", evidence });
}

async function experimentChecks(input: PreflightInput): Promise<PreflightCheck[]> {
  const { prereg: body, admin, knownExperimentId } = input;
  const out: PreflightCheck[] = [];
  const specs = metricSpecs(body);
  const primary = specs[0];

  let feature = null;
  let existing = null;
  try {
    feature = await admin.findFeature(body.flagKey);
    existing = await admin.findExperiment(body.flagKey);
  } catch (e) {
    const detail = `could not inspect Flagsmith: ${e instanceof Error ? e.message : String(e)}`;
    return [
      check({ id: "primary_metric_first", title: "Primary metric is attached first", status: "fail", blocking: true, detail }),
      check({ id: "mv_option_keys", title: "Multivariate option keys are valid", status: "fail", blocking: true, detail }),
      check({ id: "experiment_slot_free", title: "No conflicting experiment on the feature", status: "fail", blocking: true, detail }),
    ];
  }

  // primary_metric_first
  const title1 = "Primary metric is attached first (the dashboard graphs metrics[0] only)";
  if (existing) {
    const detail = await admin.getExperiment(existing.id);
    const first = detail.metrics[0];
    if (first && primary && first.metric_name !== undefined && first.metric_name !== primary.name) {
      out.push(
        check({
          id: "primary_metric_first",
          title: title1,
          status: "fail",
          blocking: true,
          detail: `existing experiment ${existing.id} has "${first.metric_name}" first, expected "${primary.name}"`,
          remediation: "Recreate the experiment with the primary metric first.",
        }),
      );
    } else {
      out.push(check({ id: "primary_metric_first", title: title1, status: "pass", blocking: true, detail: `metrics[0] of experiment ${existing.id} is the primary` }));
    }
  } else {
    out.push(check({ id: "primary_metric_first", title: title1, status: "pass", blocking: true, detail: `"${primary?.name}" will be attached first and read back to confirm` }));
  }

  // mv_option_keys
  const title2 = "Multivariate option keys are valid";
  if (feature) {
    const options = await admin.listMvOptions(feature.id);
    const bad = mvOptionMismatches(options, body);
    out.push(
      bad.length > 0
        ? check({ id: "mv_option_keys", title: title2, status: "fail", blocking: true, detail: bad.join("; "), remediation: "Fix or delete the conflicting options in Flagsmith." })
        : check({ id: "mv_option_keys", title: title2, status: "pass", blocking: true, detail: `${options.length} existing option(s) match the pre-registration` }),
    );
  } else {
    out.push(check({ id: "mv_option_keys", title: title2, status: "pass", blocking: true, detail: 'keys are unique slugs and none is "control"; options will be created with default_percentage_allocation 0' }));
  }

  // experiment_slot_free
  const title3 = "No conflicting experiment on the feature";
  if (!existing) {
    out.push(check({ id: "experiment_slot_free", title: title3, status: "pass", blocking: true, detail: "no non-completed experiment on this feature" }));
  } else if (knownExperimentId === existing.id) {
    out.push(check({ id: "experiment_slot_free", title: title3, status: "pass", blocking: true, detail: `experiment ${existing.id} (${existing.status}) is this ExPilot experiment; launch is idempotent` }));
  } else {
    out.push(
      check({
        id: "experiment_slot_free",
        title: title3,
        status: "warn",
        blocking: true,
        detail: `a non-completed experiment ${existing.id} (${existing.status}) already exists on "${body.flagKey}"; launch will verify it against the pre-registration and reuse it only if identical (Flagsmith allows one at a time)`,
      }),
    );
  }
  return out;
}

/** Deterministic launch preflight (no LLM). Read-only. Blocking checks that fail stop the launch. */
export async function runPreflight(input: PreflightInput): Promise<PreflightReport> {
  const checks: PreflightCheck[] = [
    await warehouseCheck(input.admin, input.selfHosted),
    sdkCheck(input.scan),
    eventsUrlCheck(input.scan, input.selfHosted),
    variationKeysCheck(input.prereg, input.scan),
    metricEventsCheck(input.prereg, input.scan),
    flagUsedCheck(input.prereg, input.scan),
    ...(await experimentChecks(input)),
  ];
  return {
    experimentKey: input.prereg.experimentKey,
    ranAt: nowIso(input.clock),
    checks,
    passed: !checks.some((c) => c.blocking && c.status === "fail"),
  };
}
