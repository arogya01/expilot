# @expilot/cli

`expilot`, the command line over the same `ExpilotServices` the console uses. Run from the repo root:

```
npm run expilot -- <command>            # tsx apps/cli/src/index.ts
npm run demo:mock                       # the whole loop, offline
scripts/demo.sh both                    # ship scenario, then rollback scenario
```

| Command | What it does |
| --- | --- |
| `plan "<hypothesis>" --repo <path> [--demo-small]` | LLM drafts, code computes sample size, prereg is locked by sha256. `--demo-small`: demo assumptions (121 identities per arm, no minimum duration) so a few hundred simulated users can decide |
| `amend <key> --file body.json --reason ...` | the only way to change a locked prereg (audited). After launch or a readout it needs a typed gate and is disclosed at Gate 2 |
| `preflight <key>` | deterministic launch checks, read-only |
| `launch <key>` | Launch Dossier, **Gate 1** (type the flag key), idempotent create, start |
| `simulate <key> --users N --effect "variant:+12%"` | real `@flagsmith/nodejs` traffic, every identity `simulated=true`. Against live Flagsmith it is a typed gate; delivery is verified server-side (`flushed` alone proves nothing) |
| `readout <key>` | cooldown-aware refresh, independent Beta-Binomial stats, decision, grounded memo |
| `watch <key>` | readouts no faster than the cooldown; stops at the first terminal decision, never closes |
| `close <key> [variation] [--override "<reason>"]` | **Gate 2** (type the variation key), `complete/`, cleanup patch |
| `status [key]`, `memo <key>` | inspect |
| `cleanup <key> <variation> [--override "<reason>"]` | regenerate the patch; a variation other than the one rolled out needs an override reason |
| `audit verify <key>` / `audit show <key>` | hash-chain check / listing |
| `mock serve [--port 8765]` | keep the mock Flagsmith alive so separate commands share it |
| `demo [--scenario ship\|rollback] [--users N]` | everything above in one process, gates auto-answered and printed as `[demo] human typed: ...` |

Every command takes `--json` (one JSON document on stdout, human text on stderr; `watch` prints one JSON event per line; errors are `{"error":{"code","message"}}`).

Exit codes: `0` ok, `1` error, `2` usage or refused option, `3` preflight blocked, `4` gate declined / decision conflict, `5` refresh cooldown.

## Gates

- A gate is a human typing the exact flag key (launch) or variation key (close) at an interactive terminal. A non-TTY stdin is refused, so a script or agent cannot answer for you.
- `--yes` exists only against the bundled mock (`EXPILOT_FLAGSMITH=mock`) and is announced as `[mock --yes]`. Against live Flagsmith it exits with code 2.
- Choosing something other than what the decision allows is refused unless `--override "<reason>"` is given; the reason is stored on the approval and the audit log.
- Only `demo` auto-answers gates, and it prints every answer.
- To drive a gate in live testing (CI), wrap the command in a pty and type the key: `(sleep 8; printf 'my_flag\r') | script -q /dev/null infra/ex.sh launch my_flag`. There is deliberately no bypass flag for live mode.

## Config

`EXPILOT_FLAGSMITH=mock|live` (default mock), `EXPILOT_LLM=mock|anthropic` (default anthropic when `ANTHROPIC_API_KEY` is set, else mock). Live needs `FLAGSMITH_API_URL`, `FLAGSMITH_ORG_API_KEY`, `FLAGSMITH_ENVIRONMENT_KEY`, `FLAGSMITH_PROJECT_ID`; `FLAGSMITH_EVENTS_URL` is optional (derived as `<host>/api/`). An optional `.env` in the working directory is loaded without overriding existing variables. `--experiments-dir` / `EXPILOT_EXPERIMENTS_DIR` chooses where state lives.

Mock Flagsmith is in-process and starts empty for each command. To use separate commands against it, run `expilot mock serve` and export the variables it prints (that is `live` mode pointed at the mock).
