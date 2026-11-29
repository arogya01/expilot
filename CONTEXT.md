# ExPilot

ExPilot decides Flagsmith experiments safely from pre-registered rules, independent Bayesian statistics, human-typed approval gates, and verified code cleanup patches.

## Language

**Experiment Plan**:
The SHA-256-locked definition of a flag experiment's arms, primary metric, guardrails, sample size, and stopping rules.
_Avoid_: pre-registration in UI copy, spec

**Control**:
The baseline version users already see before the experiment.
_Avoid_: current version as sole label

**Variant**:
A candidate change tested against Control, labelled by what users see alongside its Flagsmith key.
_Avoid_: treatment, new version as sole label

**Guardrail**:
A secondary metric with a strict harm tolerance that forces rollback if breached, even early.
_Avoid_: protected metric, safety metric

**Simulated traffic**:
Synthetic exposures and events sent through the real Flagsmith SDK for testing or demos, always labelled simulated.
_Avoid_: pretend users, fake traffic

**Approval Gate**:
A mandatory human confirmation wall requiring exact typed text before ExPilot mutates Flagsmith.
_Avoid_: confirm button, auto-approve

**Audit Record**:
The append-only, SHA-256 hash-chained history of plan locks, approvals, Flagsmith API calls, and overrides.
_Avoid_: decision record, raw log
