# ExPilot: the experiment closer for Flagsmith

**Flagsmith Experimentation makes it easy to start an A/B test. ExPilot decides it: it pre-registers the rules before launch, reads the results honestly, and rolls out the winner only when a human types the confirmation.**

Built for the WeMakeDevs x Flagsmith "Toggle Wars" hackathon, Track 02 (AI agents + feature flags).

## The problem: nobody automates the decision half

Most "AI + feature flags" demos are the same prompt: *describe a flag, get a flag created*. Flagsmith's own setup prompt already does that. The part of an experiment that goes wrong in real life comes after creation:

- Teams peek at a dashboard every day and ship the first time it looks green (the false-positive rate climbs well above 5%).
- Nobody checks that traffic really split 50/50 (a sample ratio mismatch silently invalidates the result).
- The "guardrail" metric (refunds, errors) is glanced at, not enforced.
- Nobody deletes the losing branch, so the flag lives in the code forever.

An agent cannot even attempt this with the official Flagsmith MCP server: its OpenAPI filter drops `start/`, `pause/`, `complete/` and `results/refresh/`, so an MCP agent can create an experiment but cannot start it, refresh its results or close it. ExPilot calls those endpoints directly, behind human gates. Creating the flag, variants, metrics and experiment still exists, but as a thin, list-then-create step in the middle, not the product.

## 20-second quickstart (offline, no accounts, no network after install)

Needs Node 22 or newer.

```sh
npm ci                        # npm install also works
npm run expilot -- demo       # plan, launch, simulate, readout, close, cleanup patch, audit verify
npm run console               # the approval console (prints a one-time login URL)
```

`npm run expilot -- demo` runs the entire loop in one process against a bundled mock Flagsmith and a deterministic mock LLM, then prints something like:

```
 DECISION: SHIP complete_secure_checkout   rule PRIMARY_WIN
SRM: chi2 0.05 (df 1), p=0.827 ok
Cross-check vs Flagsmith: agree  [complete_secure_checkout: ExPilot 100.0% vs Flagsmith 100.0%]
git apply --check: ok; typecheck: ok (typecheck of patched copy: no new errors)
audit chain OK: 55 events, each hashed to the previous
```

More offline runs:

```sh
scripts/demo.sh both          # a SHIP run, then a ROLL_BACK run where a guardrail is harmed
scripts/verify.sh             # typecheck every workspace, then every test
```

The mock is faithful to the source-verified Flagsmith API contract, and the **real `@flagsmith/nodejs` SDK** sends real exposures and events to it. Simulated traffic is always labelled `SIMULATED` in the readout, the memo and the Gate 2 dossier. The demo auto-answers the two human gates and prints every answer as `[demo] human typed: ...`. Nothing else ever does.

## The loop (and its two human gates)

| Step | Command | What happens |
| --- | --- | --- |
| 1. Pre-register | `expilot plan "<hypothesis>" --repo <path>` | An LLM *proposes* a pre-registration: flag key, variations, primary metric, up to 3 guardrails with tolerances, baseline, minimum detectable effect, win threshold, stopping rules. **Sample size is computed by code, never by the LLM.** The repo is grepped for existing `trackEvent` names so metrics are grounded in real events. The file is locked by sha256. |
| 2. Launch | `expilot launch <key>` | Deterministic preflight, then a Launch Dossier. **Gate 1: you type the flag key.** Only then are the flag, variants, metrics and experiment created or reused, and `start/` called. |
| 3. Traffic | `expilot simulate <key> --users N --effect "variant:+30%"` | Demo traffic through the real SDK (`getExperimentFlag`, `trackEvent`, `flushEvents`). Every identity carries `simulated=true`. |
| 4. Read out | `expilot readout <key>` | Cooldown-aware `results/refresh/`, independent Bayesian recomputation, SRM, guardrail harm, a cross-check against Flagsmith's numbers, and a **deterministic decision**. The LLM only narrates a memo. |
| 5. Close | `expilot close <key>` | **Gate 2: you type the variation key.** Calls `complete/`, then writes a cleanup patch. It never applies the patch. |
| 6. Watch | `expilot watch <key>` | Polls no faster than the 5-minute cooldown, stops at the first terminal decision, and waits for Gate 2. It cannot close an experiment. |

Every command takes `--json`. Exit codes and flags are in `apps/cli/README.md`.

**Preflight** (all deterministic, nothing is left to the model): a warehouse connection exists and is connected; SDK versions in the target repo meet the minimums (`@flagsmith/flagsmith` 12.4.0, `@flagsmith/nodejs` 9.1.0, `flagsmith` for Python 6.3.0); the events URL ends in `/api/` and not `/api/v1/` (the SDKs append `v1/events`, so `/api/v1/` posts to `/api/v1/v1/events` and 404s); the variation keys used in code match the pre-registration; every metric event is tracked in code; and the primary metric is attached first, because the Flagsmith dashboard graphs only the first metric.

**Gate 2 is not a rubber stamp.** If you type a variation that contradicts the decision (for example shipping the variant on `ROLL_BACK`), ExPilot refuses unless you pass `--override "<reason>"`, and the reason is logged. The close dossier also lists any pre-registration amendments, so a quietly changed threshold is visible at the moment of approval.

## Decision rules (pre-registered, deterministic code)

Applied in this order:

1. **SRM p < 0.001** (only meaningful from 100 identities) gives `INVALID`. Shipping is blocked and likely causes are listed.
2. **Any guardrail with P(harm beyond tolerance) >= 0.95** gives `ROLL_BACK`, even early.
3. **Below the minimum sample or minimum duration, or stale Flagsmith data,** gives `KEEP_RUNNING` with a peeking warning.
4. **Primary P(beats control) >= the win threshold and no guardrail harm** gives `SHIP <variation>`. Before the maximum sample the required probability is stricter (0.995 for a 0.95 threshold) because looking every few minutes at a fixed 0.95 inflates false ships (about 14% in an A/A simulation, about 5% with the correction; see `scripts/peek-calibration.ts`). With two or more treatments the winner must also be the best of all arms. A SHIP is never issued while a guardrail cannot be assessed.
5. **Maximum sample reached with no winner** gives `INCONCLUSIVE`: keep control, show the expected loss.

The memo is LLM prose over computed numbers. A grounding validator rejects any memo that contains a number not present in the stats payload (or a different decision), and falls back to a deterministic template memo.

## What Flagsmith computes vs what ExPilot recomputes (honestly)

Read from the Flagsmith v2.295.2 source and confirmed against a live self-hosted instance:

| | Flagsmith | ExPilot |
| --- | --- | --- |
| Model | Normal approximation (delta method), each treatment vs control | Independent Beta-Binomial posteriors from the raw counts (`variants[*].n / sum`) |
| Win probability | `chance_to_win`, pairwise vs control | P(beats control) per treatment, plus P(best of all arms) |
| Expected loss | Not provided | Computed |
| Lift interval | Its own interval in the results payload | 95% credible interval of relative lift |
| SRM | `srm_p_value`, expected to be `null` for experiments created through the API or UI rollout path | Chi-square from exposed identities per arm; the only SRM in the loop |
| Guardrails | No concept (extra metrics only) | Tolerance and P(harm) per guardrail, enforced by the decision rules |
| Inference floors | Hidden below 50 identities per arm, and below 5 conversions per arm for occurrence metrics | Mirrors the same floors (guardrails use only the 50-identity floor so harm cannot hide) |

ExPilot **cross-checks** its P(beats control) against Flagsmith's `chance_to_win` and reports `agree` or a gap. Because the models differ, a small gap is expected and ExPilot never calls Flagsmith wrong; it flags large disagreements for a human.

## Safety model (this is judged, so it is specific)

- **The LLM never holds a mutating capability.** Its tools are read-only (repo grep, stats) or propose-only (a pre-registration draft). It cannot create, start, complete or update anything.
- **Every mutating Flagsmith call needs an `Approval`** that only the human-facing layer can mint: a CLI prompt that needs an interactive terminal, or a console POST with the typed confirmation text. The admin client checks signature, single-use nonce, action, target, pre-registration hash and TTL at runtime, and logs it.
- **Gates need a human.** The CLI refuses a non-TTY stdin. `--yes` exists only against the in-process mock and is announced. Against live Flagsmith it exits with code 2. There is deliberately no bypass flag. To script a gate in live testing you must wrap it in a pty, which is intentionally awkward (see `apps/cli/README.md`).
- **The pre-registration is locked** by sha256 and cross-checked against the audit chain. Changes are amendments with a new hash, a reason and a diff. After launch or a readout, an amendment needs its own typed gate and is disclosed at Gate 2 and in every later memo.
- **Simulated traffic into a live environment is a typed gate**, and rolling out on simulated data against live Flagsmith needs an override reason.
- **Audit:** every action, approval, amendment and Flagsmith API call (keys redacted) is appended to `experiments/<key>/audit.jsonl` as a sha256 hash chain, with an HMAC-keyed head anchor so truncation is detected. Verify with `expilot audit verify <key>`. This exists because on self-hosted OSS and the free plan `GET /audit/` returns zero rows (`audit_log_visibility_days = 0`).
- **Secrets** come from environment variables at runtime and never reach disk, audit data, `--json` output or logs. Repo grep results sent to the LLM skip secret-bearing files and are scrubbed.
- **The cleanup patch is never applied.** ExPilot prints the exact `git` and `gh` commands for you to run.

## The approval console

```sh
npm run console               # builds the SPA, serves http://127.0.0.1:4317
```

The server prints a **one-time login URL**. Open it to get an HttpOnly session cookie; without it nothing answers, so a script that merely reaches the port cannot read the CSRF token or drive the gates. The console shows the experiment list, the locked pre-registration, the Launch Dossier with Gate 1, the readout (posterior chart, SRM badge, guardrails, decision), Gate 2 with typed confirmation, the cleanup diff and the audit timeline. `EXPILOT_CONSOLE_GATES=cli-only` makes it read-only for gates. `EXPILOT_CONSOLE_PORT` changes the port. The approver recorded in the audit log is the OS user running the console, never text from the page.

## Against a real Flagsmith

The live path was exercised end to end (plan, preflight, launch, simulate, readout, close, audit verify) against a **self-hosted Flagsmith 2.295.2** brought up from `infra/`. Flagsmith Cloud has not been tried.

**Self-hosted, with the compose file in `infra/`** (details in `infra/README.md`):

```sh
docker compose -f infra/docker-compose.yml up -d     # Flagsmith 2.295.2 + Postgres + task processor on 127.0.0.1:8000
npx tsx infra/bootstrap.ts                           # first run: admin, org, project, environment, org API key, warehouse -> .env.local
infra/ex.sh plan "<hypothesis>" --repo demo/checkout-app
infra/ex.sh launch checkout_cta_copy                 # Gate 1 needs a real terminal
```

Experimentation on self-hosted OSS needs `EXPERIMENTATION_ENABLED=true` and a warehouse connection of type `postgres` with config `{"source": "flagsmith_database"}`; the compose file and bootstrap script set both.

**Any Flagsmith (environment variables):**

```sh
export EXPILOT_FLAGSMITH=live
export FLAGSMITH_API_URL=http://localhost:8000/api/v1/    # Admin API base
export FLAGSMITH_ORG_API_KEY=...                          # Admin API key, sent as "Authorization: Api-Key ..."
export FLAGSMITH_ENVIRONMENT_KEY=...                      # SDK environment key
export FLAGSMITH_PROJECT_ID=1
export FLAGSMITH_EVENTS_URL=http://localhost:8000/api/    # must end in /api/, NOT /api/v1/
export ANTHROPIC_API_KEY=...                              # optional; without it the mock LLM drafts and narrates
```

The events URL is a separate SDK option that defaults to Flagsmith Cloud. Setting only the API URL silently sends events to Cloud. `expilot simulate` refuses a bad events URL, then checks server-side that events were really received.

**Live mode without an account, using the bundled mock as a long-running server** (state survives across separate commands):

```sh
npm run expilot -- mock serve                        # prints the exports below, default port 8765
export EXPILOT_FLAGSMITH=live FLAGSMITH_API_URL=http://127.0.0.1:8765/api/v1/ \
  FLAGSMITH_EVENTS_URL=http://127.0.0.1:8765/api/ FLAGSMITH_ORG_API_KEY=mock-org-api-key \
  FLAGSMITH_ENVIRONMENT_KEY=mock-environment-key FLAGSMITH_PROJECT_ID=1 EXPILOT_LLM=mock
npm run expilot -- plan "<hypothesis>" --repo demo/checkout-app --demo-small
npm run expilot -- launch checkout_cta_copy          # Gate 1: type checkout_cta_copy at the prompt
```

The `--demo-small` preset (121 identities per arm, no minimum duration) exists so a few hundred simulated users can reach a decision. It is a demo assumption and is not for real experiments.

## Flagsmith features used

| Flagsmith capability | Where ExPilot uses it |
| --- | --- |
| Warehouse connections: `GET environments/{env}/warehouse-connections/` | Preflight (is a connection present and `connected`?) and the post-simulation delivery check (`total_events_received`) |
| Feature create: `POST projects/{id}/features/` | Creates the control flag if it does not exist (looked up first, since no create is idempotent) |
| Multivariate options: `POST projects/{id}/features/{feature}/mv-options/` | One option per variation, weight 0 (traffic weights live in the experiment rollout) |
| Experiment metrics: `POST .../experiment-metrics/` | Creates or reuses the primary and guardrail metrics |
| Experiments: `POST .../experiments/` (with `experiment_rollout`) | Creates the experiment with the primary metric first |
| `POST .../experiments/{id}/start/` | Launch, after Gate 1. Not reachable through the official MCP |
| `POST .../experiments/{id}/results/refresh/` | Readout. Returns 202 with an empty body, so ExPilot tracks the 5-minute cooldown locally and handles 429 `Retry-After`. Not reachable through the official MCP |
| `GET .../experiments/{id}/results/` | Polled for `as_of`, `refresh_requested_at`, `last_error_at`; raw `n / sum / sum_squares` feed the Bayesian recomputation; `is_final` after close |
| `POST .../experiments/{id}/complete/` | Gate 2 rollout: `{rollout_decision, rollout_variant}`, where `rollout_variant` is the option **id**, mapped from the variation key. Not reachable through the official MCP |
| `@flagsmith/nodejs` `getExperimentFlag()`, `trackEvent()`, `flushEvents()` | The simulator, with a configured true effect; exposures are recorded only through the real SDK path |
| SDK events endpoint (`POST /api/v1/events`) and identities endpoint | Where the SDK sends data; the mock serves both so the real SDK works against it |
| `experiments/{id}` read, `featurestates` | Variation key to option id mapping, and verification after close |

The full source-verified contract (41 endpoints, with live-verified corrections) is `docs/flagsmith-contract.md` and `docs/contract.json`.

## Architecture

```mermaid
flowchart LR
  subgraph Human["Human-facing layer (the only place an Approval is minted)"]
    CLI["CLI: expilot<br/>typed prompts, TTY required"]
    CON["Console: Hono API + React<br/>login URL, CSRF, typed confirmation"]
  end
  subgraph Core["@expilot/agent: ExpilotServices"]
    LLM["LLM layer<br/>read-only + propose-only tools<br/>Anthropic or mock"]
    STATS["@expilot/stats<br/>Beta-Binomial, SRM, sample size,<br/>decision engine"]
    GUARD["Approval guard + audit hash chain"]
    CLEAN["@expilot/cleanup<br/>ts-morph patch"]
    SIM["@expilot/simulator<br/>real @flagsmith/nodejs SDK"]
  end
  ADMIN["@expilot/flagsmith<br/>typed Admin API client"]
  FS[("Flagsmith<br/>Admin API + SDK endpoints<br/>or bundled mock")]
  REPO[("Target repo<br/>cleanup.patch, never applied")]
  FILES[("experiments/key/<br/>prereg.json, audit.jsonl,<br/>readouts, cleanup.patch")]

  CLI -->|Approval| GUARD
  CON -->|Approval| GUARD
  CLI --> Core
  CON --> Core
  LLM -. proposes only .-> Core
  Core --> STATS
  Core --> CLEAN
  Core --> SIM
  GUARD -->|checked on every mutating call| ADMIN
  ADMIN --> FS
  SIM --> FS
  CLEAN -->|patch for a human to apply| REPO
  Core --> FILES
```

Packages: `contracts` (shared types and zod schemas), `flagsmith` (Admin API client), `mock-flagsmith` (in-memory HTTP server faithful to the contract), `stats`, `agent`, `cleanup`, `simulator`; apps `cli` and `console`; `demo/checkout-app` (a fixture app using the real experiment SDK calls for flag `checkout_cta_copy`). Start with `docs/architecture.md`.

## Limitations (stated up front)

- **Flagsmith Experimentation is Beta**, and the contract here comes from source at tag v2.295.2 plus one live self-hosted run. Behaviour may change, and where the real server and the mock ever disagree, the mock is wrong.
- **Demo data is simulated and labelled.** The simulator's identities carry `simulated=true`, and every readout, memo and Gate 2 dossier says so. A simulated "win" says nothing about real users.
- **Results refresh has a 5-minute cooldown** (HTTP 429 with `Retry-After`). `watch` polls no faster than that, so a real readout is never instantaneous.
- Metrics are **occurrence-only** in this version (did the identity do it at least once). Mean and sum metrics are not decided on yet.
- The early-look correction is a calibrated heuristic, not a formal alpha-spending test.
- Flagsmith applies no tolerance, guardrail or primary-metric concept: those are ExPilot logic on top of extra attached metrics, and "the primary metric is `metrics[0]`" is a dashboard behaviour the API does not guarantee.
- Not exercised against a live server: `pause`, the `KEEP_RUNNING`, `INVALID` and `ROLL_BACK` decisions on live data (they are covered by tests and the offline `rollback` scenario), `watch` live, and the Anthropic provider (no API key was available, so only the mock LLM was run end to end).
- An agent or person with shell access to the machine can read the console login URL or the audit key. The gates defend against an LLM and a stray script, not against a hostile local user.

## The litmus test

**Delete Flagsmith and ExPilot is useless.** Every number it reasons about comes from Flagsmith's experiment results and warehouse counts, every action it takes is a Flagsmith Admin API call, and its simulator exists only to push real exposures and events through the real Flagsmith SDK.

## License

MIT, see `LICENSE`.
