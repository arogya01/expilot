# ExPilot local Flagsmith (self-hosted OSS)

Real Flagsmith `2.295.2` (image tag has NO `v` prefix: `docker.flagsmith.com/flagsmith/flagsmith:2.295.2`),
Postgres 15.5, task processor. Experimentation is enabled with `EXPERIMENTATION_ENABLED=true`; events are stored in
Postgres through a warehouse connection of type `postgres` with config `{source: flagsmith_database}`.
Compose project name: `expilot-flagsmith`. API/UI: http://localhost:8000 (bound to 127.0.0.1 only).

## Up
    docker compose -f infra/docker-compose.yml up -d
    npx tsx infra/bootstrap.ts          # first time only: admin, org, project, environment, org API key, warehouse -> .env.local

Health: `GET http://localhost:8000/health/liveness/` returns 200.
Admin login for the UI: see `EXPILOT_LOCAL_ADMIN_EMAIL` / `EXPILOT_LOCAL_ADMIN_PASSWORD` in `.env.local` (gitignored, throwaway).

## Run ExPilot against it
    infra/ex.sh plan "<hypothesis>" --repo demo/checkout-app --key checkout_cta_copy
    infra/ex.sh preflight checkout_cta_copy
    infra/ex.sh launch checkout_cta_copy        # Gate 1 needs a real TTY; type the flag key
    infra/ex.sh simulate checkout_cta_copy --users 300 --effect "complete_secure_checkout:+100%"
    infra/ex.sh readout checkout_cta_copy       # refresh cooldown is 300 s
    infra/ex.sh close checkout_cta_copy complete_secure_checkout   # Gate 2 needs a real TTY

`infra/ex.sh` loads `.env.local` via `tsx --env-file` (EXPILOT_FLAGSMITH=live, EXPILOT_LLM=mock).
Non-TTY note: wrap in `script -q /dev/null infra/ex.sh ...` and pipe the typed key (local testing only).

## Down (keeps data)
    docker compose -f infra/docker-compose.yml down

## Reset (DESTROYS this stack's data only; also invalidates .env.local keys)
    docker compose -f infra/docker-compose.yml down -v
    rm .env.local && docker compose -f infra/docker-compose.yml up -d && npx tsx infra/bootstrap.ts
Also clear `experiments/<key>/` (local ExPilot state) so it does not point at deleted Flagsmith ids.

## Helpers
- `infra/probe.ts GET|POST <path>`: authenticated call under `environments/{env}/` for evidence gathering.
- (Finding F1, mv-options needing `feature` in the body, is fixed in `packages/flagsmith`; the old workaround script is gone.)

## State left by the smoke test
Project 1 / environment `Development`, feature `checkout_cta_copy` (id 1), experiment 1 COMPLETED
(rolled out `complete_secure_checkout`). To re-demo without a full reset, plan a new key.
