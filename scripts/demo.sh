#!/usr/bin/env bash
# Runs the offline ExPilot demo (in-process mock Flagsmith + mock LLM, no accounts, no network).
# Usage: scripts/demo.sh [ship|rollback|both] [extra expilot demo flags]
set -euo pipefail
cd "$(dirname "$0")/.."
which="${1:-both}"
shift || true
run() { EXPILOT_FLAGSMITH=mock EXPILOT_LLM=mock npm run --silent expilot -- demo --scenario "$1" "${@:2}"; }
case "$which" in
  ship) run ship "$@" ;;
  rollback) run rollback "$@" ;;
  both) run ship "$@"; echo; run rollback "$@" ;;
  *) echo "usage: $0 [ship|rollback|both] [demo flags]" >&2; exit 2 ;;
esac
