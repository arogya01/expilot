import chalk from "chalk";
import type {
  AuditEvent,
  CleanupResult,
  CloseDossier,
  Decision,
  DecisionKind,
  ExperimentView,
  LaunchDossier,
  LaunchResult,
  PlanResult,
  PreflightReport,
  ReadoutRecord,
  SimulationResult,
} from "@expilot/contracts";

const pct = (x: number | null, digits = 1): string => (x === null ? "n/a" : `${(x * 100).toFixed(digits)}%`);
const signedPct = (x: number, digits = 1): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(digits)}%`;
const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));
const padL = (s: string, n: number): string => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const rule = (title: string): string => chalk.bold.cyan(`\n== ${title} ${"=".repeat(Math.max(2, 68 - title.length))}`);

const KIND_STYLE: Record<DecisionKind, (s: string) => string> = {
  SHIP: (s) => chalk.bold.black.bgGreen(s),
  ROLL_BACK: (s) => chalk.bold.white.bgRed(s),
  INVALID: (s) => chalk.bold.white.bgMagenta(s),
  KEEP_RUNNING: (s) => chalk.bold.black.bgYellow(s),
  INCONCLUSIVE: (s) => chalk.bold.white.bgBlue(s),
};

export function decisionBanner(d: Decision): string {
  const label = ` DECISION: ${d.kind}${d.winner ? ` ${d.winner}` : ""} `;
  const lines = [KIND_STYLE[d.kind](label) + chalk.dim(`  rule ${d.rule}`)];
  for (const r of d.reasons) lines.push(`  - ${r}`);
  if (d.peekingWarning) lines.push(chalk.yellow("  ! Peeking warning: do not decide on early data; wait for the pre-registered sample and duration."));
  for (const c of d.likelyCauses) lines.push(chalk.magenta(`  ? likely cause: ${c}`));
  lines.push(
    d.allowedCloseKeys.length > 0
      ? chalk.dim(`  Gate 2 accepts without override: ${d.allowedCloseKeys.join(", ")}`)
      : chalk.dim("  Gate 2: closing now would need an --override reason"),
  );
  return lines.join("\n");
}

export function dataLabelBanner(label: "live" | "simulated"): string {
  return label === "simulated"
    ? chalk.bold.yellow("[SIMULATED DATA] traffic came from the ExPilot simulator (trait simulated=true). It shows the workflow, not real users.")
    : chalk.dim("[live data]");
}

export function renderPlan(plan: PlanResult): string {
  const b = plan.prereg.body;
  const out = [rule(`Pre-registration ${b.experimentKey}`)];
  out.push(`${chalk.bold("Hypothesis")}  ${b.hypothesis}`);
  out.push(`${chalk.bold("Flag")}        ${b.flagKey}   control "${b.control.value.value}"`);
  for (const v of b.variations) out.push(`${chalk.bold("Variation")}   ${v.key} "${v.value.value}" at ${v.weight}%`);
  out.push(`${chalk.bold("Primary")}     ${b.primaryMetric.metric.name} [${b.primaryMetric.metric.event}] ${b.primaryMetric.metric.direction}; baseline ${pct(b.baselineRate)}, MDE ${pct(b.mde, 0)} relative`);
  for (const g of b.guardrails) out.push(`${chalk.bold("Guardrail")}   ${g.metric.name} [${g.metric.event}] ${g.metric.direction}; tolerance ${pct(g.tolerance)} relative`);
  out.push(
    `${chalk.bold("Sample")}      ${b.sampleSize.perArm}/arm planned (computed, ${b.sampleSize.method}, alpha ${b.sampleSize.alpha}, power ${b.sampleSize.power}); min ${b.minIdentitiesPerArm}, max ${b.maxIdentitiesPerArm} per arm; min duration ${b.minDurationHours}h`,
  );
  out.push(`${chalk.bold("Rules")}       SHIP at P>=${b.winThreshold} at the max sample (P>=${1 - (1 - b.winThreshold) / 10} before it; best-of-all-arms with 2+ treatments; never with an unassessable guardrail); ROLL_BACK at guardrail P(harm)>=${b.stoppingRules.guardrailHarmThreshold}; INVALID at SRM p<${b.stoppingRules.srmAlpha}`);
  out.push(`${chalk.bold("Locked")}      sha256 ${plan.prereg.lock.currentSha256}`);
  if (plan.scan) out.push(`${chalk.bold("Repo scan")}   ${plan.scan.scannedFiles} files, tracked events: ${[...new Set(plan.scan.trackedEvents.map((t) => t.event))].join(", ") || "none"}`);
  for (const n of plan.notes) out.push(chalk.dim(`  note: ${n}`));
  return out.join("\n");
}

const STATUS_STYLE: Record<string, (s: string) => string> = {
  pass: chalk.green,
  fail: chalk.red,
  warn: chalk.yellow,
  skip: chalk.dim,
};

export function renderPreflight(r: PreflightReport): string {
  const out = [rule("Preflight")];
  for (const c of r.checks) {
    const style = STATUS_STYLE[c.status] ?? ((s: string) => s);
    out.push(`${style(pad(c.status.toUpperCase(), 5))} ${pad(c.id, 22)} ${c.detail}`);
    if (c.status === "fail" && c.remediation) out.push(chalk.dim(`      fix: ${c.remediation}`));
    for (const e of c.evidence.slice(0, 3)) out.push(chalk.dim(`      at ${e}`));
  }
  out.push(r.passed ? chalk.green("Preflight passed.") : chalk.red.bold("Preflight BLOCKED: fix the failing checks before launch."));
  return out.join("\n");
}

export function renderLaunchDossier(d: LaunchDossier): string {
  const out = [renderPreflight(d.preflight), rule("Launch dossier")];
  out.push(...d.summary);
  out.push("", chalk.bold("Planned Flagsmith changes (list-then-create):"));
  for (const s of d.plannedSteps) out.push(`  ${s.disposition === "create" ? chalk.yellow("+") : chalk.dim("=")} ${s.description}`);
  return out.join("\n");
}

export function renderLaunchResult(r: LaunchResult): string {
  const out = [rule("Launched")];
  for (const s of r.steps) {
    // "start experiment" is an action, not an object: it reads "started" / "already running", never "created start experiment".
    const isStart = s.description === "start experiment";
    const label = isStart ? (s.disposition === "created" ? chalk.green("started") : chalk.dim("running")) : s.disposition === "created" ? chalk.green("created") : chalk.dim("reused ");
    const what = isStart ? "experiment" : s.description;
    out.push(`  ${label} ${what}${s.flagsmithId === null ? "" : chalk.dim(` (id ${s.flagsmithId})`)}`);
  }
  out.push(chalk.green(`Experiment is ${r.state.flagsmith?.status ?? "?"}; started ${r.state.flagsmith?.startedAt ?? "?"}`));
  return out.join("\n");
}

export function renderSimulation(r: SimulationResult): string {
  const out = [rule("Simulated traffic"), chalk.bold.yellow("[SIMULATED] every identity carries simulated=true")];
  out.push(`identities ${r.identitiesRequested}, seed ${r.seed}, not exposed ${r.notExposed}, ${r.durationMs.toFixed(0)}ms, flushed ${r.flushed}`);
  for (const [variant, n] of Object.entries(r.exposedByVariant)) {
    const conv = r.conversionsByVariantAndEvent[variant] ?? {};
    out.push(`  ${pad(variant, 28)} exposed ${padL(String(n), 6)}   ${Object.entries(conv).map(([e, c]) => `${e}=${c}`).join("  ")}`);
  }
  return out.join("\n");
}

export function renderReadout(rec: ReadoutRecord): string {
  const { report, decision, results, memo } = rec;
  const out = [rule(`Readout ${results.experimentKey}`), dataLabelBanner(results.dataLabel)];
  out.push(chalk.dim(`as of ${results.asOf ?? "n/a"}; refresh ${rec.refresh}${rec.cooldownRemainingSeconds === null ? "" : ` (cooldown ${rec.cooldownRemainingSeconds}s left)`}; final ${results.isFinal}`));
  out.push("", decisionBanner(decision), "");

  const p = report.primary;
  out.push(chalk.bold(`Primary: ${p.metricName} [${p.event}] (${p.direction})`));
  if (!p.inference.visible) out.push(chalk.yellow(`  inference hidden: ${p.inference.hiddenReason}`));
  out.push(chalk.dim(`  ${pad("arm", 28)}${padL("identities", 11)}${padL("conv", 7)}${padL("rate", 8)}  ${pad("95% CI", 18)}${padL("P(best)", 9)}`));
  for (const a of p.arms) {
    out.push(
      `  ${pad(a.variantKey, 28)}${padL(String(a.identities), 11)}${padL(String(a.conversions), 7)}${padL(pct(a.rate), 8)}  ${pad(`${pct(a.posterior.ci95Low)}-${pct(a.posterior.ci95High)}`, 18)}${padL(pct(a.pBest, 1), 9)}`,
    );
  }
  for (const c of p.comparisons) {
    out.push(
      `  ${c.variantKey} vs control: P(beats control) ${chalk.bold(pct(c.pBeatsControl))}, lift ${signedPct(c.relativeLift.median)} [${signedPct(c.relativeLift.ci95Low)}, ${signedPct(c.relativeLift.ci95High)}], expected loss ship ${pct(c.expectedLoss.ifShipVariant, 2)} / keep ${pct(c.expectedLoss.ifKeepControl, 2)}`,
    );
  }
  for (const g of report.guardrails) {
    out.push("", chalk.bold(`Guardrail: ${g.metricName} [${g.event}] (${g.direction}, tolerance ${pct(g.tolerance)})`) + (g.breached ? chalk.red.bold("  BREACHED") : ""));
    if (!g.inference.visible) out.push(chalk.yellow(`  inference hidden: ${g.inference.hiddenReason}`));
    for (const a of g.arms) out.push(`  ${pad(a.variantKey, 28)}${padL(String(a.identities), 11)}${padL(String(a.conversions), 7)}${padL(pct(a.rate), 8)}`);
    for (const c of g.comparisons) {
      out.push(`  ${c.variantKey}: P(harm beyond tolerance) ${c.breached ? chalk.red.bold(pct(c.pHarm)) : pct(c.pHarm)}, change ${signedPct(c.relativeChange.median)} [${signedPct(c.relativeChange.ci95Low)}, ${signedPct(c.relativeChange.ci95High)}]`);
    }
  }

  const s = report.srm;
  out.push(
    "",
    s.evaluated
      ? `SRM: chi2 ${s.chiSquare?.toFixed(2)} (df ${s.degreesOfFreedom}), p=${s.pValue === null ? "n/a" : s.pValue.toPrecision(3)} ${s.flagged ? chalk.bgRed.white.bold(" SRM FAIL ") : chalk.green("ok")}`
      : chalk.dim(`SRM: not evaluated (needs >= ${s.minTotalIdentities} identities)`),
  );
  const sm = report.sample;
  out.push(
    `Sample: ${(sm.progress * 100).toFixed(0)}% of the pre-registered minimum (${sm.minIdentitiesPerArm}/arm); min sample ${sm.minSampleReached ? "reached" : "NOT reached"}, min duration ${sm.minDurationReached ? "reached" : "NOT reached"}${sm.elapsedHours === null ? "" : ` (${sm.elapsedHours.toFixed(2)}h elapsed)`}`,
  );
  const cc = report.crossCheck;
  out.push(`Cross-check vs Flagsmith: ${cc.status}${cc.rows.map((r) => `  [${r.variantKey}: ExPilot ${pct(r.expilotPBeatsControl)} vs Flagsmith ${pct(r.flagsmithChanceToWin)}]`).join("")}`);
  for (const n of cc.notes) out.push(chalk.dim(`  ${n}`));

  out.push(rule("Memo"), chalk.bold(memo.headline), memo.summary);
  for (const b of memo.bullets) out.push(`  - ${b}`);
  out.push(chalk.bold(`Recommendation: ${memo.recommendation}`));
  for (const c of memo.caveats) out.push(chalk.yellow(`  ! ${c}`));
  out.push(chalk.dim(`(memo source: ${memo.source}; numbers are grounded in the computed stats)`));
  return out.join("\n");
}

export function renderCloseDossier(d: CloseDossier): string {
  return [rule("Close dossier (Gate 2)"), ...d.summary].join("\n");
}

export function renderCleanup(r: CleanupResult): string {
  const out = [rule("Cleanup patch")];
  out.push(`patch: ${r.patchPath}`);
  for (const f of r.files) out.push(`  ${f.path}: ${f.callSitesCollapsed} call site(s) collapsed, ${f.deadBranchesRemoved} dead branch(es) removed, +${f.linesAdded}/-${f.linesRemoved}`);
  out.push(
    `git apply --check: ${r.validation.gitApplyCheck.ok ? chalk.green("ok") : chalk.red("FAILED")}; typecheck: ${r.validation.typecheck.skipped ? "skipped" : r.validation.typecheck.ok ? chalk.green("ok") : chalk.red("FAILED")} (${r.validation.typecheck.output})`,
  );
  for (const w of r.warnings) out.push(chalk.yellow(`  ! ${w}`));
  if (r.applyCommands.length > 0) {
    out.push("", chalk.bold("ExPilot does NOT apply the patch. Run these yourself:"));
    for (const c of r.applyCommands) out.push(`  $ ${c}`);
  }
  return out.join("\n");
}

export function renderStatusList(views: ExperimentView[]): string {
  if (views.length === 0) return chalk.dim("No experiments yet. Start with: expilot plan \"<hypothesis>\" --repo <path>");
  const out = [chalk.dim(`${pad("experiment", 28)}${pad("state", 10)}${pad("decision", 36)}data`)];
  for (const v of views) {
    const d = v.latestReadout?.decision;
    out.push(
      `${pad(v.prereg.body.experimentKey, 28)}${pad(v.state.lifecycle, 10)}${pad(d ? `${d.kind}${d.winner ? ` ${d.winner}` : ""}` : "no readout", 36)}${v.state.simulationRuns.length > 0 ? "simulated" : "live"}`,
    );
  }
  return out.join("\n");
}

export function renderStatus(v: ExperimentView): string {
  const b = v.prereg.body;
  const out = [rule(`Experiment ${b.experimentKey}`)];
  out.push(`lifecycle ${chalk.bold(v.state.lifecycle)}; flagsmith ${v.state.flagsmith ? `experiment ${v.state.flagsmith.experimentId} (${v.state.flagsmith.status})` : "not launched"}`);
  out.push(`prereg sha256 ${v.prereg.lock.currentSha256.slice(0, 16)}...  amendments ${v.prereg.amendments.length}`);
  for (const a of v.prereg.amendments) out.push(chalk.dim(`  #${a.index} ${a.at} by ${a.by}: ${a.reason} (${a.changes.map((c) => c.path).join(", ")})`));
  out.push(`simulation runs ${v.state.simulationRuns.length}  ${dataLabelBanner(v.state.simulationRuns.length > 0 ? "simulated" : "live")}`);
  if (v.state.closed) out.push(`closed ${v.state.closed.at}: rolled out ${chalk.bold(v.state.closed.chosenKey)} (decision ${v.state.closed.decisionKind}${v.state.closed.overrideReason ? `, OVERRIDE: ${v.state.closed.overrideReason}` : ""})`);
  if (v.latestReadout) out.push("", decisionBanner(v.latestReadout.decision));
  else out.push(chalk.dim("no readout yet"));
  return out.join("\n");
}

export function renderAudit(events: AuditEvent[]): string {
  return events.map((e) => `${padL(String(e.seq), 3)} ${e.ts} ${pad(e.actor, 6)} ${pad(e.type, 20)} ${chalk.dim(e.hash.slice(0, 10))}`).join("\n");
}
