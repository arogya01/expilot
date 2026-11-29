# ExPilot architecture

ExPilot is "the experiment closer" for Flagsmith Experimentation (Beta). The wedge is the DECISION half that the official Flagsmith MCP cannot do (its OpenAPI filter drops `start/`, `pause/`, `complete/`, `results/refresh/`): pre-registration, an honest readout, guardrails, SRM, a human-gated close and a cleanup patch. Creation exists, but it is a thin, list-then-create step.

Source of truth for the Flagsmith side is `docs/flagsmith-contract.md` and `docs/contract.json`. Source of truth for every shared type is `packages/contracts` (frozen; see "Change control").

## 1. Package graph

```
                            @expilot/contracts   (zod schemas, types, interfaces, errors; no I/O, browser-safe)
                                    ^
   +------------+-----------+-------+--------+-------------+-----------+
   |            |           |                |             |           |
 flagsmith   mock-flagsmith  stats        simulator      cleanup      (all depend ONLY on contracts,
 (admin     (HTTP server;    (Beta-       (real          (ts-morph)    plus third-party libs)
  client)    contract-       Binomial,    @flagsmith/
             faithful)       SRM,         nodejs SDK)
                             decision)
   ^            ^              ^             ^              ^
   +------------+--------------+-------------+--------------+
                                    |
                                  agent   (@expilot/agent: LLM layer, approval + audit primitives, file store,
                                    |      repo scan, preflight, ExpilotServices orchestration, runtime wiring)
                          +---------+----------+
                          |                    |
                         cli (@expilot/cli)   console (@expilot/console: Hono API + Vite/React SPA)
```

Rules:

- Libraries (`flagsmith`, `mock-flagsmith`, `stats`, `simulator`, `cleanup`) import only `@expilot/contracts`. They never import each other. They receive collaborators (clock, guard, audit sink, fetch) by constructor injection.
- `agent` is the only package that imports the other libraries, and it is the only place that wires them (`createRuntime`).
- `apps/cli` and `apps/console` import only `@expilot/agent` and `@expilot/contracts`. They are thin: parse args or HTTP, call `ExpilotServices`, render. No business logic.
- Workspace symlinks already exist in `node_modules/@expilot/*`, so cross-package imports work without `npm install`. Packages are consumed from source (`"exports": "./src/index.ts"`). Adding a `dependencies` entry to your own `package.json` is allowed for documentation; do not run `npm install` unless you own installs.
- Relative imports inside a package use the `.js` suffix (ESM + `moduleResolution: bundler`; tsx and vite map `.js` to `.ts`).

## 2. Cross-package function signatures (binding, not in contracts)

Contracts freeze data and interfaces. These factory signatures are the only other agreement between builders. Export them exactly.

| Package | Export | Signature |
| --- | --- | --- |
| `@expilot/flagsmith` | `createFlagsmithAdmin` | `(config: FlagsmithAdminConfig, deps: { experimentKey: string; preregHash: () => string; guard: ApprovalGuard; audit: AuditSink; clock: Clock; fetch?: typeof fetch }) => FlagsmithAdmin`. One instance per experiment: `experimentKey` is the audit key and the expected approval `target`; `preregHash()` is the expected `Approval.preregHash`. |
| `@expilot/flagsmith` | `normalizeResults` | `(input: { experimentKey: string; experiment: ExperimentDetail; results: FlagsmithResultsObject; prereg: PreregBody; dataLabel: DataLabel; fetchedAt: string }) => NormalizedResults` (maps metric_id to prereg metrics via `experiment.metrics`, orders primary first). |
| `@expilot/flagsmith` | `pollResults` | `(admin: FlagsmithAdmin, experimentId: number, opts: { requestedAt: string; clock: Clock; intervalSeconds?: number; timeoutSeconds?: number }) => Promise<FlagsmithResultsObject>` (contract 5.4 polling protocol; throws `ContractError` on `last_error_at > as_of` or on timeout). |
| `@expilot/mock-flagsmith` | `startMockFlagsmith` | `(opts?: { port?: number; host?: string; clock?: Clock; seedWarehouseConnection?: boolean }) => Promise<MockFlagsmithHandle>`; handle = `{ apiUrl, eventsApiUrl, environmentKey, orgApiKey, projectId, close(): Promise<void>, reset(): void }`. `apiUrl` ends `/api/v1/`, `eventsApiUrl` ends `/api/`. Port 0 picks a free port. `seedWarehouseConnection` default true (a connected `postgres` + `{source:"flagsmith_database"}` connection). |
| `@expilot/stats` | `createStatsEngine`, `createDecisionEngine` | `() => StatsEngine`, `() => DecisionEngine`. Also export the building blocks: `betaPosterior`, `probBeatsControl`, `probBest`, `srmChiSquare`, `sampleSize`. |
| `@expilot/simulator` | `createTrafficSimulator`, `parseEffectSpec`, `defaultPersonas` | `() => TrafficSimulator`; `(spec: string, primaryEvent: string) => Effect[]` (grammar in `simulation.ts`); `Persona[]`. |
| `@expilot/cleanup` | `createCleanupGenerator` | `() => CleanupGenerator`. |
| `@expilot/agent` | `loadConfig` | `(env: Record<string, string \| undefined>) => ExpilotConfig` (env var names in `ENV_VARS`). |
| `@expilot/agent` | `createRuntime` | `(config: ExpilotConfig, deps?: { clock?: Clock; nonces?: NonceSource; llm?: LlmProvider }) => Promise<Runtime>` where `Runtime = { services: ExpilotServices; human: { issuer: ApprovalIssuer }; audit: AuditLog; store: ExperimentStore; config: ExpilotConfig; close(): Promise<void> }`. In mock mode it starts `startMockFlagsmith` and fills `apiUrl`/`eventsApiUrl`/keys. **`runtime.human` is only for apps/cli (after a prompt) and apps/console (after a typed POST).** `services` never exposes the issuer. |
| `@expilot/agent` | primitives | `sha256Hex(text)`, `createFileAuditLog(store, clock)`, `createFileExperimentStore(dir)`, `createApprovalIssuer(secret, clock, nonces)`, `createApprovalGuard(secret, audit)`, `createMockLlm()`, `createAnthropicLlm(config)`, `createGroundingValidator()`, `createMemoNarrator(llm, validator)`, `createPreregDrafter(llm, stats)`, `scanRepo(root)`, `runPreflight(...)`. |

## 3. Data flow per command

All commands accept `--json` (prints the service result object verbatim, secrets redacted) and work offline with `EXPILOT_FLAGSMITH=mock EXPILOT_LLM=mock`. Disk layout: `experiments/<key>/{prereg.json, state.json, audit.jsonl, readouts/*.json, cleanup.patch, cleanup.json}`.

### plan "<hypothesis>" --repo <path>   -> `services.plan`

1. `scanRepo(path)` (read-only): SDK deps, events URL options, `trackEvent` names, flag usages -> `RepoScan`.
2. `PreregDrafter.draft` (LLM, read-only tools `grep_repo`, `list_tracked_events`) -> `PreregDraft`. The LLM picks key, variations, metrics, guardrails (max 3), baseline rate, MDE.
3. `StatsEngine.sampleSize` fills `sampleSize`, `minIdentitiesPerArm`, `maxIdentitiesPerArm` DETERMINISTICALLY (any LLM-provided values are overwritten).
4. `PreregBodySchema.parse`, `canonicalize` -> `sha256Hex` -> `PreRegistration.lock` (`originalSha256 == currentSha256`). Written to `prereg.json`, `state.json` lifecycle `locked`.
5. Audit: `prereg.drafted`, `llm.call`, `prereg.locked`.

`amend` (CLI: `expilot amend <key> --reason ... --file new.json`) diffs bodies into `AmendmentChange[]`, appends an `Amendment`, updates `lock.currentSha256`, audits `prereg.amended`. Writing `prereg.json` any other way is a bug.

### launch <key>   -> `prepareLaunch`, human Gate 1, `launch`

1. `preflight` (deterministic, no LLM): warehouse connection present and `connected`; SDK versions in the target repo meet `MIN_SDK_VERSIONS`; events URL ends `/api/` and not `/api/v1/` (checks the events option, not `apiUrl`); variation keys in code match prereg; metric events are tracked in code (case-sensitive); primary metric is attached first; MV option keys not `control`; no other non-completed experiment on the feature (409 guard). -> `PreflightReport`.
2. `prepareLaunch` inspects Flagsmith read-only (list-then-create) to build `plannedSteps` (create or reuse) and the Launch Dossier. If a blocking check failed, `gate` is null and launch is refused (`PreflightBlockedError`).
3. **GATE 1.** The CLI prompts, the console shows a typed-confirmation box; the human types the flag key. `ApprovalIssuer.issue(gate1 request)` mints one `Approval` per action.
4. `launch(key, approvals)`: `POST features/` (if absent) -> `POST mv-options/` per variation (`default_percentage_allocation: 0`, key set) -> `POST experiment-metrics/` per metric (reuse by exact name) -> `POST experiments/` (primary metric first, `experiment_rollout.enabled:false`, weights from prereg) -> read back `GET experiments/{id}/` to confirm `metrics[0]` is the primary and to record `mvOptionIds` -> `POST start/`. Every call goes through `FlagsmithAdmin`, which consumes the matching approval first.
5. State: `lifecycle: launched`, `flagsmith` ids. Audit: `gate.presented`, `approval.granted`, `flagsmith.call`*, `experiment.launched`.

### simulate <key> --users N --effect <spec>   -> `services.simulate`

`TrafficSimulator.run` drives the real `@flagsmith/nodejs` SDK against `config.apiUrl` / `config.eventsApiUrl` (`getExperimentFlag(feature, identifier, traits)` -> `trackEvent(event, {identifier})` -> `flushEvents()`), with named personas, seeded PRNG, and trait `simulated=true` on every identity. `state.simulationRuns` is appended, which makes every later readout `dataLabel: "simulated"`. Simulation uses the SDK environment key, not the admin key, and needs no approval (it does not mutate Flagsmith configuration).

### readout <key>   -> `services.readout`

1. Cooldown: if `now - state.lastRefreshRequestedAt < 300s`, skip the refresh (`refresh: "skipped_cooldown"`, remaining seconds reported). Else `admin.refreshResults` (a 429 becomes `CooldownError`, the retry-after is recorded; `state.lastRefreshRequestedAt` updated).
2. `pollResults` every 10 s up to 120 s until `as_of >= requestedAt` (failure if `last_error_at > as_of`; the last good payload is kept).
3. `normalizeResults` -> `NormalizedResults` (control first, primary metric first, `dataLabel` from state).
4. `StatsEngine.computeReport`: independent Beta-Binomial posteriors from raw counts, pBest, P(beats control), lift CI, expected loss, SRM against the pre-registered split (only at >= 100 identities), guardrail harm probabilities, sample progress, cross-check vs Flagsmith (`chance_to_win` is pairwise and normal-approximation based, so a gap is a warning, never "Flagsmith is wrong"). Inference is hidden below 50 identities per arm and 5 conversions per arm, mirroring Flagsmith.
5. `DecisionEngine.decide` applies the pre-registered rules in the order documented on `DecisionRuleSchema` (SRM, guardrail, min sample/duration, win, max-sample).
6. `MemoNarrator.narrate`: the LLM sees only computed stats; `GroundingValidator` rejects any number not in the payload and falls back to the deterministic template memo.
7. `ReadoutRecord` saved. Audit: `readout.computed`, `decision.made`, `memo.generated`.

### close <key> <variation>   -> `prepareClose`, human Gate 2, `close`

1. `prepareClose` loads the latest readout (readout is run first if none/stale), builds `CloseDossier`: decision, `requiresOverride` (chosen key not in `decision.allowedCloseKeys`), and the `complete/` payload. `GET experiments/{id}/` maps prereg key -> MV option integer id.
2. **GATE 2.** The human types the variation key to roll out (or `control`). A choice contradicting the decision is refused (`DecisionConflictError`) unless an override reason is supplied (`--override "<reason>"`), which is stored in the `Approval` and audited as `override.used`.
3. `close(key, key, approvals)`: `POST complete/` with `{rollout_decision, rollout_variant?}` -> state `closed` -> one more `results/refresh/` if the cooldown allows (to freeze final results; otherwise reported) -> `CleanupGenerator.generate`.
4. Cleanup (ts-morph) collapses experiment call sites to the chosen variation, removes dead branches and unused hooks/imports, writes `experiments/<key>/cleanup.patch`, validates with `git apply --check` in a temp copy and a typecheck of the patched copy. It does NOT apply the patch; `CloseResult.nextCommands` lists the exact `git`/`gh` commands for the human.

### watch <key>   -> `services.watch`

Loop: `readout` no faster than the cooldown (waits via `Clock.sleep`), yield `tick`; stop at the first `decision.terminal` and yield `terminal`. It then pauses for Gate 2. `watch` has no code path to `close`.

### audit verify <key>   -> `services.auditVerify`

Reads `audit.jsonl`, recomputes `hash = sha256hex(canonicalize({seq, ts, experimentKey, type, actor, data, prevHash}))` and the `prevHash` links (first event links to `AUDIT_GENESIS_HASH`). Reports the first broken `seq`.

## 4. Safety model (judged)

1. **The LLM never holds mutating capabilities.** `LlmToolDef.kind` is `"read" | "propose"`; there is no mutating kind. The agent package registers only repo-grep, stats-read and proposal tools. The Flagsmith admin client is never reachable from an LLM tool handler.
2. **Approvals are the only way to mutate.** Every mutating `FlagsmithAdmin` method has a REQUIRED `approval: Approval` as its last parameter. The client calls `ApprovalGuard.consume(approval, { action, target, preregHash }, clock)` before the HTTP request. `consume` checks: present, HMAC signature (per-process secret), single-use nonce, action, target, prereg hash (`lock.currentSha256`), TTL. Failures throw `ApprovalError` and are audited as `approval.rejected`.
3. **Only the human-facing layer mints approvals.** `ApprovalIssuer.issue` takes the typed confirmation (Gate 1: the flag key; Gate 2: the variation key) and compares it with `GateRequest.acceptedConfirmations`. It is held in `runtime.human`, constructed for apps/cli (after an interactive prompt) and apps/console (after a POST carrying the typed text). `ExpilotServices` methods only accept already-minted `Approval[]`.
4. **Gate 2 is stricter than the decision.** Choosing something other than `decision.allowedCloseKeys` needs an override reason that lands in the approval and the audit log.
5. **Prereg lock.** The body is hashed (sha256 of canonical JSON). Edits are amendments (new hash, reason, author, diff) in `prereg.json` and the audit log. Approvals bind to the current hash, so a silent edit between approval and call fails the guard.
6. **Honest labelling.** Simulated traffic is labelled in `NormalizedResults`, `StatsReport`, `Decision` and `Memo` (`dataLabel`). The memo is number-grounded or a template.
7. **Audit.** Append-only hash chain per experiment, API keys and the approval signature redacted. Needed because OSS/Free `GET /audit/` returns 0 rows.
8. **Secrets.** Only from env vars at runtime; never written to disk, audit data, `--json` output or logs. Tests never need them.

## 5. Ownership table

One owner per path. Read anything; write only what you own. If you need a change in a path you do not own, report it in `openIssues`.

| Builder | Owns (write access) | Delivers |
| --- | --- | --- |
| Interfaces (done) | `packages/contracts/**`, `docs/architecture.md` | frozen contracts, this doc |
| B1 Flagsmith | `packages/flagsmith/**`, `packages/mock-flagsmith/**` | typed Admin client, `normalizeResults`, `pollResults`, in-memory contract-faithful server incl. SDK endpoints (`/identities/`, `/flags/`, `/events`) so the real SDK works |
| B2 Stats | `packages/stats/**` | `StatsEngine`, `DecisionEngine`, sample-size, SRM, cross-check |
| B3 Agent | `packages/agent/**` | `ExpilotServices`, runtime wiring, config, approval issuer/guard, file audit log, file store, LLM providers, drafter, narrator, grounding validator, repo scan, preflight |
| B4 Cleanup + fixture | `packages/cleanup/**`, `demo/checkout-app/**` | ts-morph cleanup, patch validation, fixture app for flag `checkout_cta_copy` |
| B5 Simulator + CLI | `packages/simulator/**`, `apps/cli/**` | `TrafficSimulator`, effect-spec parser, commander CLI, interactive gates, `demo` command |
| B6 Console | `apps/console/**` | Hono API over `ExpilotServices` + Vite/React SPA |
| Lead (integration) | repo root files (`package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `README.md`), `experiments/.gitkeep`, `docs/flagsmith-contract.*`, `docs/demo-script.md`, `.scratch/` | installs, final wiring checks, docs, demo |

Dependency-direction check for builders: B1 B2 B4 B5(simulator) depend only on contracts and can start immediately; B3 codes against the contracts interfaces and the factory signatures in section 2 (stub imports of other packages until they land); B5(cli) and B6 code against `ExpilotServices` and can mock it.

## 6. Decisions builders must know

1. **Contract wins over the SPEC.** Examples: `refresh` is async (poll `GET results/`); Flagsmith's stats are a normal approximation, `chance_to_win` is pairwise vs control (compare to `pBeatsControl`, never to `pBest`); `srm_p_value` is expected to be null so ExPilot's SRM is the only one; complete uses the MV option integer id; `flushEvents()` not `flush()`; JS package is `@flagsmith/flagsmith`.
2. **Metrics are occurrence-only in v1.** `PreregBody.primaryMetric` and guardrails use `OccurrenceMetricDefSchema` (aggregation `occurrence`, direction `up|down`). The decision engine is Beta-Binomial only. `NormalizedMetric` keeps `sum/sumSquares` and the other aggregations so a later version can add them.
3. **Guardrail semantics are ExPilot logic, not Flagsmith's.** `tolerance` is a RELATIVE degradation (0.02 = 2%), "worse" follows `metric.direction`. Flagsmith's `expected_direction` is just a label we write. Primary metric is attached first because the dashboard graphs `metrics[0]` only; verify by reading back.
4. **Treatment weights** are percent of experiment traffic, `control = 100 - sum(weights)`; they go into `experiment_rollout.multivariate_feature_state_values` (not the flag), MV option `default_percentage_allocation` is always 0. SRM expected shares = weights/100 for treatments, control the remainder (computed over the arms in the experiment, not the rollout percentage).
5. **Hash recipe.** `sha256Hex(canonicalize(x))`; `canonicalize` is in contracts (sorted keys, no whitespace, `undefined` dropped). Prereg hash input = `PreregBody` only. Audit hash input = `{seq, ts, experimentKey, type, actor, data, prevHash}`. Approval signature input = every other Approval field.
6. **Time and randomness are injected.** Use `Clock` (`now()`, `sleep(ms)`) and `NonceSource`; seeded PRNG for simulation and Monte Carlo (`ComputeReportInput.seed`, default 1). No `Date.now()` / `Math.random()` in logic that tests assert on.
7. **Response schemas are loose, request schemas strict.** Unknown response keys pass through; unverified fields (projects, environments, mv-options list bodies) are optional. Never invent fields.
8. **Decision precedence** is fixed by `DecisionRuleSchema` docs: SRM_FAILED, GUARDRAIL_HARM, BELOW_MIN_SAMPLE/BELOW_MIN_DURATION, PRIMARY_WIN, MAX_SAMPLE_NO_WINNER, NO_WINNER_YET. `allowedCloseKeys`: SHIP `[winner]`; ROLL_BACK, INVALID, INCONCLUSIVE `["control"]`; KEEP_RUNNING `[]`. `terminal` is true for everything except KEEP_RUNNING.
9. **Inference visibility** mirrors Flagsmith: hidden unless every arm has >= 50 identities and (occurrence) >= 5 conversions. Hidden means `comparisons: []` and `pBest: null`, and the decision cannot be SHIP or a guardrail ROLL_BACK from hidden inference (SRM can still fire at >= 100 identities).
10. **Gate typed text.** Gate 1: the flag key. Gate 2: the variation key (or `control`). Case-sensitive exact match.
11. **Idempotency is list-then-create** (`findFeature`, `findMetricByName`, `findExperiment`, `listMvOptions`). A non-completed experiment on the feature blocks create with 409, so preflight checks `experiment_slot_free` first.
12. **Mock fidelity.** The mock must emit `variant` and `metadata.experiment.{id,name,in_experiment}` from `POST /identities/` while the experiment is `running` (none when paused or created), reject `$`-prefixed events other than `$flag_exposure`, require a warehouse connection with `{source:"flagsmith_database"}` for `POST /events` (404 otherwise), return 202 on refresh with an empty body and compute results asynchronously from received events, enforce the 300 s cooldown with `429` + `Retry-After` and body `{detail}`, 400 before start, and return `srm_p_value: null`.
13. **Events URL.** Preflight and simulator use `eventsApiUrl = <host>/api/`; `/api/v1/` posts to `/api/v1/v1/events` (404).
14. **JSON output** (`--json`) is the service result object as produced (zod-validated), one JSON document on stdout, logs on stderr.

## 7. Change control

`packages/contracts` is frozen. If a builder finds a contract bug, they report it in `openIssues` with the exact schema/field and the proposed change; the lead applies it in one place and re-runs `npm run typecheck && npm test`. Additive, backwards-compatible changes (new optional field, new enum member) can be made by the lead without notifying builders; breaking changes require a short note to all builders.

## 8. Review round after the live smoke test (what changed and why)

Independent review plus a real run against self-hosted Flagsmith 2.295.2 changed the following. The contract package was extended additively (the change-control rule above); nothing was removed.

- **Flagsmith contract**: `CreateMvOptionRequest` now requires `feature` (live: 400 without it). The mock enforces it and mirrors real behaviour (`as_of` pinned to `ended_at` after complete, DRF wording for a missing field). `pollResults` returns on `is_final`.
- **Decision engine** (`packages/stats/src/decision.ts`): precedence is unchanged, the rules got sharper. A guardrail is judged from its posterior at any conversion count (only a 50-identity floor). With 2+ treatments a SHIP needs `pBest >= required` as well as `pBeatsControl >= required`. `required` is `winThreshold` at the maximum sample and `1 - (1 - winThreshold) / 10` before it (sequential-look protection, calibrated by `scripts/peek-calibration.ts`). No SHIP while a guardrail is unassessable. New rule `STALE_RESULTS` (KEEP_RUNNING), set by the readout service, never by `decide`, when the Flagsmith payload is older than a refresh already requested or older than 20 minutes. Sample size honours the primary direction and Bonferroni-splits alpha across treatments.
- **Memo grounding**: numbers are compared signed, percent tokens match fractions only, leading-dot decimals and non-ASCII digits are read, spelled-out quantities are rejected, and the decision check scans every text field.
- **Pre-registration lock** is cross-checked against the audit chain (`prereg.locked`, `prereg.amended` hashes). **Audit** has an HMAC head anchor (`audit.head`, key outside `experiments/`) and a lock file for concurrent writers.
- **New human gates** (additive `ApprovalAction` / `ApprovalGate` members): `prereg.amend` (`gate_amend`, required after launch or a readout, disclosed at Gate 2 and in every memo) and `simulate.live` (`gate_simulate`, live Flagsmith only). `ExpilotServices` gained `prepareAmend` and `prepareSimulate`.
- **Gate 2** decides on a readout taken within the last 60 s under the current prereg hash (`ReadoutRecord.preregHash`), never a stale stored one, and on live Flagsmith with simulated data it needs an override reason.
- **Simulate** refuses a wrong events URL, and reports delivery from the server's `total_events_received` (before vs after), because `flushEvents()` resolving is not delivery.
- **Console**: one-time login URL, HttpOnly SameSite=Strict session, CSRF header, approver = server identity, `EXPILOT_CONSOLE_GATES=cli-only`.
- **Cleanup**: the printed commands run from the git top level with `--directory=<prefix>` when the target is a subdirectory, stage only the touched files, and validation also runs `git apply --check -v` against the real work tree (a "Skipped patch" is a failure).
- **Repo grep** skips secret-bearing names (`.env.json`, `secrets.*`, keys) and only searches source and manifests; matches are scrubbed before they reach the LLM.
