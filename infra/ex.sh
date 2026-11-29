#!/bin/sh
# Run the ExPilot CLI against the local Flagsmith using infra-bootstrapped creds: infra/ex.sh <command...>
cd "$(dirname "$0")/.." && exec npx tsx --env-file=.env.local apps/cli/src/index.ts "$@"
