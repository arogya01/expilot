#!/usr/bin/env bash
# The same checks CI should run: typecheck every workspace, then every test.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run typecheck
npm test
