# ExPilot demo video: 150-second shot list

Target length 150 s (2:30). Every command below was run exactly as written against the bundled mock Flagsmith served over HTTP (`expilot mock serve`) with the mock LLM, including both typed gates. The recording environment is the mock, not a real Flagsmith instance, so the voice-over must not claim otherwise (see "What to say about the environment").

One idea carries the video: **Flagsmith can start an experiment. ExPilot decides it, and a human closes it.**

## Setup before recording (about 8 minutes, off camera)

The 5-minute results cooldown makes a live readout impossible in a 150 s video, so the video uses two environments: a **fresh** one for planning and Gate 1, and a **warm** one that was launched and read out once at least 5 minutes before the take. Both are separate mock Flagsmith servers with separate state folders, so both can use the flag `checkout_cta_copy` from `demo/checkout-app`.

Use four terminals (large font, dark theme) plus a browser window. All paths are from the repo root.

**Terminal 1, mock Flagsmith for the warm experiment (leave running):**

```sh
npm ci
npm run expilot -- mock serve --port 8765
```

**Terminal 2, mock Flagsmith for the fresh experiment (leave running):**

```sh
npm run expilot -- mock serve --port 8766
```

**Terminal 3 ("WARM"), pre-warm it. Paste the environment first, then run the steps:**

```sh
export EXPILOT_FLAGSMITH=live EXPILOT_LLM=mock FLAGSMITH_PROJECT_ID=1 \
  FLAGSMITH_API_URL=http://127.0.0.1:8765/api/v1/ FLAGSMITH_EVENTS_URL=http://127.0.0.1:8765/api/ \
  FLAGSMITH_ORG_API_KEY=mock-org-api-key FLAGSMITH_ENVIRONMENT_KEY=mock-environment-key \
  EXPILOT_EXPERIMENTS_DIR=.scratch/demo/warm
H="Changing the checkout CTA from 'Buy now' to 'Complete secure checkout' increases completed checkouts without increasing refund requests"
npm run expilot -- plan "$H" --repo demo/checkout-app --demo-small
npm run expilot -- launch checkout_cta_copy                  # Gate 1: type  checkout_cta_copy
npm run expilot -- simulate checkout_cta_copy --users 400 --effect "complete_secure_checkout:+100%"   # typed gate: type  checkout_cta_copy
npm run expilot -- readout checkout_cta_copy                 # starts the 5-minute cooldown clock
```

Then **wait at least 5 minutes** before the take. Do not run `close` yet.

**Terminal 4 ("FRESH"): environment only, no commands yet:**

```sh
export EXPILOT_FLAGSMITH=live EXPILOT_LLM=mock FLAGSMITH_PROJECT_ID=1 \
  FLAGSMITH_API_URL=http://127.0.0.1:8766/api/v1/ FLAGSMITH_EVENTS_URL=http://127.0.0.1:8766/api/ \
  FLAGSMITH_ORG_API_KEY=mock-org-api-key FLAGSMITH_ENVIRONMENT_KEY=mock-environment-key \
  EXPILOT_EXPERIMENTS_DIR=.scratch/demo/fresh
```

**Browser:** start the console on the WARM environment from a fifth shell that has the WARM variables exported, open the one-time login URL it prints (it works once), and open the experiment's **Decide** stage (`#/x/checkout_cta_copy/decide`).

```sh
npm run console            # prints http://127.0.0.1:4317/login?code=...
```

To re-record, stop both mock servers (their state is in memory), start them again, and use new `EXPILOT_EXPERIMENTS_DIR` folders. A key that already has state will refuse to be planned twice.

## What to say about the environment

Say: "Everything you see runs against a Flagsmith API simulator that is faithful to the contract I read from the v2.295.2 source, with the real Flagsmith Node SDK sending the traffic. I also ran the full loop once against a self-hosted Flagsmith 2.295.2." Do not say the footage is a real Flagsmith server. Say "simulated traffic" out loud once, because the product labels it everywhere.

## Shot list

| Time | Screen | On-screen action (exact) | Voice-over |
| --- | --- | --- | --- |
| **0:00-0:10** | Browser, console, WARM experiment, **Decide** stage | Already open. Show the `Ready to ship` verdict, Bayesian posterior chart, grounded AI summary, and SRM/Flagsmith cross-check strip. The `Simulated traffic` indicator is visible. | "This is ExPilot closing a Flagsmith experiment. It already ran the numbers, checked the traffic split, checked the guardrail, and decided. Nobody has clicked ship yet." |
| **0:10-0:25** | Title card (two lines of text, no terminal) | Line 1: `Flagsmith MCP can create an experiment.` Line 2: `It cannot start, refresh or complete one.` | "Every agent demo creates a flag. The official MCP server cannot even start an experiment, refresh its results or complete it. The hard part is the decision, and that is what ExPilot automates." |
| **0:25-0:45** | Terminal 4 (FRESH) | `npm run expilot -- plan "$H" --repo demo/checkout-app --demo-small` (set `H` first off camera with the same hypothesis as above). Stop on the `Sample` and `Locked` lines. | "I give it a hypothesis. The model drafts the pre-registration: primary metric, a refund guardrail, a tolerance. It found those events by grepping my repo. The sample size is computed by code, not by the model, and the whole thing is locked by a hash." |
| **0:45-1:05** | Terminal 4 (FRESH) | `npm run expilot -- launch checkout_cta_copy`. Let the preflight list scroll (PASS rows), pause on the Launch Dossier, then **type `checkout_cta_copy` at the prompt** (do not paste) and press Return. End on `Experiment is running`. | "Launch runs a deterministic preflight: warehouse connected, SDK versions, events URL, variation keys in the code. Then Gate 1. The agent cannot approve this. I have to type the flag key myself. Then it creates the flag, variants, metrics and experiment, and calls start." |
| **1:05-1:15** | Cut to Terminal 3 (WARM) | Hard cut. Overlay text: `5-minute results cooldown: here's one I launched earlier`. | "Flagsmith rate-limits result refreshes to once per five minutes, so here is one I launched earlier." |
| **1:15-1:40** | Terminal 3 (WARM) | `npm run expilot -- readout checkout_cta_copy`. Scroll slowly: the `[SIMULATED DATA]` banner, `DECISION: SHIP complete_secure_checkout   rule PRIMARY_WIN`, the primary table, the guardrail line `P(harm beyond tolerance)`, the `SRM ... ok` line, then `Cross-check vs Flagsmith: agree`, then the grounded memo. | "ExPilot refreshes Flagsmith's results, then recomputes the statistics itself from the raw counts with a Bayesian model. It checks sample ratio mismatch, which Flagsmith's own field leaves empty here. It checks the guardrail, cross-checks Flagsmith's numbers, and applies the pre-registered rule. The model only writes the memo, and any number it invents is rejected. This traffic is simulated, and the readout says so." |
| **1:40-1:55** | Terminal 3 (WARM) | First: `npm run expilot -- close checkout_cta_copy control` and hold on `Refused: choosing "control" contradicts the decision SHIP`. Then: `npm run expilot -- close checkout_cta_copy complete_secure_checkout --override "recorded demo: data is simulated"`. At the Gate 2 prompt **type `complete_secure_checkout`** and press Return. End on `Closed. Rolled out "complete_secure_checkout"`. | "Gate 2. If I try to roll back against the decision, it refuses unless I give a logged reason. Because this is simulated data on a live environment, I do have to give one. Then I type the variation myself, and only then does ExPilot call complete." |
| **1:55-2:10** | Browser, console, **Decide** stage (post-close) or Terminal 3: `cat .scratch/demo/warm/checkout_cta_copy/cleanup.patch` | Show the live rolled-out **Checkout Preview** (`Complete secure checkout` at 100%) and the inline `Code cleanup diff` (`CheckoutButton.tsx`, `OrderSummary.tsx`, `checkout.ts` collapsing to the winner). Point at the `git apply --check` and `typecheck` verification. | "Then it cleans up the code. It collapses every experiment call site to the winning variation, deletes the dead branches, and proves the patch applies and still typechecks. It does not apply it. It prints the git and gh commands, and a human opens the pull request." |
| **2:10-2:25** | Terminal 3 (WARM) | `npm run expilot -- audit verify checkout_cta_copy`. Result: `audit chain OK: ... events`. Optionally expand the inline **Audit Record timeline** drawer in the console. | "Every action, approval, amendment and Flagsmith call is in a hash-chained audit log, because the free and open-source tiers return no audit history at all. This verifies it end to end." |
| **2:25-2:30** | Title card | Text: `ExPilot. Delete Flagsmith and it is useless.` plus the repo link. | "Delete Flagsmith and ExPilot is useless. That is the point. It finishes what Flagsmith Experimentation starts." |

Total spoken words are about 330, which fits 150 s at a normal pace. Trim the 0:10-0:25 narration first if you run long.

## What each shot will actually print (so you can check the take)

- Plan: `Locked      sha256 ...`, `Sample      121/arm planned (computed, two-proportion-z, alpha 0.05, power 0.8); min 121, max 242 per arm; min duration 0h`.
- Launch: `Preflight passed.` (one `WARN events_url` row is expected; the demo app builds the URL dynamically, so ExPilot asks you to check it), then `GATE 1: launching starts real traffic and creates 6 Flagsmith objects/actions.`, then six `created ...` / `started experiment` lines.
- Readout: `[SIMULATED DATA]` banner, `DECISION: SHIP complete_secure_checkout   rule PRIMARY_WIN`, `SRM: chi2 ... ok`, `Cross-check vs Flagsmith: agree`. If you record within 5 minutes of the warm readout you will instead see `refresh skipped_cooldown (cooldown Ns left)` and the previous Flagsmith data, which is honest and also makes a good shot. The exact numbers differ per run.
- Gate 2 refusal: `error: Refused: choosing "control" contradicts the decision SHIP. ExPilot only closes against the decision with --override "<reason>" (the reason is logged).`
- Close: `Closed. Rolled out "complete_secure_checkout" (complete/ {"rollout_decision":"variant","rollout_variant":2001}).` then a note that results are not final until a refresh after the cooldown, then the cleanup summary (three files collapsed) and `git apply --check: ok; typecheck: ok`.

## Safety and fallbacks

- Gates need a real terminal. Type them live; do not pipe or paste a script into them. Typing is the point of the shot.
- If the warm environment is lost (a mock server was restarted), repeat the pre-warm. Do not fake the readout.
- Offline b-roll that needs no setup at all: `npm run expilot -- demo` (the whole loop in one process, the gates auto-answered and labelled `[demo] human typed: ...`) and `scripts/demo.sh rollback` (a guardrail-harm run where trying to ship against the decision is refused). Do not present the auto-answered gates as a human approving them.
- Keep API keys out of frame. The mock keys here are placeholders, but a real run uses `.env.local`, which must stay out of the shot.
- Nothing in the video should show `.env.local`, `.expilot/audit.key` or a real login URL after it has been used.

## Cut list if you are over 150 s

1. Drop the `Cross-check` line scroll and the memo scroll (about 6 s).
2. Collapse the inline **Audit Record timeline** flash (or skip the `Guardrail breach` preset cut).
3. Shorten the title card at 0:10 to one line.
