# Flagsmith contract for ExPilot

Machine-readable twin: `docs/contract.json` (same content).

## Provenance and honesty statement

- Flagsmith: `github.com/Flagsmith/flagsmith` tag **v2.295.2** (commit `5369ece3ff3aefbd021d2496f82a7ce0e9cd04d6`, newest tag on 2026-11-26).
- Flagsmith CLI: `Flagsmith/flagsmith-cli` **v2.0.0** (Go). It has no experimentation commands.
- SDKs (tarballs read): `@flagsmith/nodejs` **9.5.0**, `@flagsmith/flagsmith` **12.6.0**. PyPI `flagsmith` 6.3.0 and 6.2.0 wheels were grepped only.
- **Everything below comes from reading source. No Flagsmith instance was run and no HTTP call was made.** Items I could not confirm are marked **UNVERIFIED** and collected at the end.
- Source paths are relative to the Flagsmith repo root. `api/...` is the Django app. `nodejs-sdk@9.5.0` and `js-sdk@12.6.0` mean the npm tarballs. Scratch clones live in `.scratch/`.

## 0. Ten facts that change the design

1. **Refresh is asynchronous.** `POST .../results/refresh/` answers `202` with an empty body. You must poll `GET .../results/`.
2. **Flagsmith's statistics are not Beta-Binomial.** They are a normal approximation (delta method), and `chance_to_win` is pairwise versus control, not P(best of all arms). There is no expected loss. ExPilot's own Bayesian numbers will legitimately differ slightly.
3. **Flagsmith's `srm_p_value` is expected to be `null`** for every experiment created through the API or UI rollout path (derived, section 7.3). ExPilot's own SRM is the only SRM.
4. **`complete/` is the rollout.** It takes `rollout_decision` (`control|variant|disable`) and `rollout_variant` (an MV option **integer id**, not a key) and rewrites the environment default.
5. **Experiment create requires `experiment_rollout`**, and variation weights live there. Nothing in the API is idempotent.
6. **There is no guardrail concept.** Guardrails are extra attached metrics. `expected_direction` is stored but used by no statistic. Tolerance and harm probability are pure ExPilot logic.
7. **Exposure needs `variant` plus `metadata.experiment.in_experiment` from the identities response.** A mock must emit them or the real Node SDK records nothing.
8. **The events URL is a separate SDK option** and defaults to Flagsmith Cloud. Self-hosted value is `<host>/api/`.
9. **Task `npm pack flagsmith@latest` fetches the wrong package.** The experimentation JS client is `@flagsmith/flagsmith`.
10. **MV option `default_percentage_allocation` defaults to 100.** Always send `0`.

## 1. Authentication and gating

**Admin API** (everything under `/api/v1/environments/{env}/...`, `/api/v1/projects/...`, `/api/__future__/...`):

```
Authorization: Api-Key <organisation master API key>
```

`Token <user token>`, a JWT cookie and OAuth2 bearer are also accepted (`api/app/settings/common.py:364-372`; `api/api_keys/authentication.py:12-23`; `docs/docs/integrating-with-flagsmith/mcp-server.mdx:50-60`). The `Api-Key ` prefix is mandatory.

**Gate on every experimentation admin endpoint** (`api/experimentation/permissions.py:9-23`): `[IsAuthenticated, ExperimentationPermission]`. It returns HTTP **403** if any of these is true:

- `EXPERIMENTATION_ENABLED` is false on the API (default false).
- The environment key does not exist.
- The caller is not environment admin. For a master key that means an **admin** key of the same organisation (`api/permissions/permission_service.py:72-79`).

`{env}` in every path is the environment's **client-side** api key (`Environment.api_key`), not the `ser.` server key.

**SDK endpoints** (`/api/v1/identities/`, `/flags/`, `/events`): header `X-Environment-Key: <client or ser.* key>` (`api/environments/authentication.py:24-41`). A bad key is 403 (derived: the class defines no `authenticate_header`). The SDK treats 401 and 403 the same.

**Throttles** on warehouse connection endpoints: writes 10/min, reads 60/min (`api/app/settings/common.py:394-395`).

## 2. Enums and constants

| Name | Values | Source |
| --- | --- | --- |
| Experiment status | `created`, `running`, `paused`, `completed` (lowercase, initial `created`; MCP text saying DRAFT is stale) | `api/experimentation/models.py:136-140` |
| Valid transitions | created->running; running->paused,completed; paused->running,completed; completed->none | `models.py:154-159` |
| Rollout decision | `control`, `variant`, `disable` | `models.py:143-146` |
| Metric aggregation | `count`, `sum`, `mean`, `occurrence` | `models.py:290-294` |
| Metric direction | `up`, `down`, `informational` (inherent polarity; `down` flips `chance_to_win`) | `models.py:297-302` |
| Expected direction | `increase`, `decrease`, `not_increase`, `not_decrease` (per attachment; unused by statistics) | `models.py:305-311` |
| Warehouse type | `flagsmith`, `snowflake`, `clickhouse`, `databricks`, `postgres` | `models.py:30-35` |
| Warehouse status | `created`, `pending_connection`, `connected`, `errored` | `models.py:38-42` |
| Value type (rollout / complete / future API) | `integer`, `string`, `boolean` | `api/features/feature_states/serializers.py:4-8` |
| MV option type (mv-options endpoint) | `unicode`, `int`, `bool` (different vocabulary) | `api/core/constants.py:3-5` |

| Constant | Value | Source |
| --- | --- | --- |
| Results refresh cooldown | **300 s** | `api/experimentation/constants.py:12` |
| Exposures refresh cooldown | 300 s (independent) | `constants.py:11` |
| Inference floor | **50 identities per arm** (all aggregations), plus **5 conversions per arm for occurrence metrics only** | `constants.py:22-23`; `services.py:486-509` |
| SRM floor | 100 total identities | `constants.py:24` |
| Control variant key | literal `control` | `constants.py:14` |
| Exposure event | `$flag_exposure` | `constants.py:5` |
| Event age limits | not older than 10 days, not more than 24 h in future, after 2020-01-01 | `constants.py:30-32` |
| Event body limit | 2,097,152 bytes (413 beyond) | `constants.py:39` |

## 3. Warehouse connections

Base: `/api/v1/environments/{env}/warehouse-connections/`. Source: `api/experimentation/views.py:101-317`, `serializers.py:57-161`. One connection per environment (DB constraint, `models.py:72-79`).

`WarehouseConnection` object: `{id, warehouse_type, status, status_detail, name, config, created_at, total_events_received, unique_events_count, last_event_received_at}`. `credentials` is write-only.

| Method and path | Request | Response and statuses |
| --- | --- | --- |
| `GET /` | query `exclude_event_stats=true` optional | `200` plain JSON array (not paginated) |
| `POST /` | see below | `201` object; `400` field errors; `403` gate; `409 {"detail":"This environment already has an active warehouse connection."}`; `429` |
| `GET /{id}/` | none | `200` object; `404` |
| `PUT\|PATCH /{id}/` | partial object | `200`; `400`; `429` |
| `DELETE /{id}/` | none | `204` (soft delete, stored events remain) |
| `POST /{id}/test-warehouse-connection/` | none | `200` object; `400 {"detail":"Connection testing is not supported for this warehouse type."}` |
| `POST /test-warehouse-connection/` | same body as create | `200 {"status","status_detail"}`; `400` |
| `GET /{id}/events/` | none | `200 {"events":[str],"is_truncated":bool}` (500 names, cached 300 s); `400` unsupported; `503 {"detail":"The warehouse is currently unreachable."}` |

**Self-hosted create body (the only one ExPilot needs):**

```json
{ "warehouse_type": "postgres", "config": { "source": "flagsmith_database" } }
```

`config` must be exactly that object and no `credentials` may be sent. It is rejected on SaaS or when the Django default DB is not PostgreSQL (`api/experimentation/warehouses/postgres.py:333-343`, `warehouses/constants.py:18`, `warehouse_validation.py:32-50`). Own PostgreSQL instead takes `config {host, port, database, schema, username, sslmode}` plus `credentials {password}`.

## 4. Metrics (environment catalogue)

Base: `/api/v1/environments/{env}/experiment-metrics/`. Trap: this is the catalogue. Attachments to an experiment are under `/experiments/{id}/metrics/` (section 5.3). Source: `views.py:774-846`, `serializers.py:164-201`, `metric_definitions.py:14-38`.

`Metric`: `{id, name, description, aggregation, direction, definition:{version:1,event}, experiments:[{id,name,status}], created_at, updated_at}`.

| Method and path | Request | Response and statuses |
| --- | --- | --- |
| `GET /` | `q`, `page`, `page_size<=999` | `200 {count,next,previous,results:[Metric]}` |
| `POST /` | `{"name","description?","aggregation":"occurrence","direction":"up","definition":{"version":1,"event":"checkout_completed"}}` | `201 Metric`; `400` |
| `GET /{id}/` | none | `200`; `404` |
| `PUT\|PATCH /{id}/` | partial | `200` |
| `DELETE /{id}/` | none | `204`; `409 {"detail":"Cannot delete a metric attached to an active experiment. Detach it or complete the experiment first."}` |

Notes: `definition.version` must be integer `1` and `event` a non-empty string. Omitted `aggregation` defaults to `mean`, omitted `direction` to `up`. The event name is case-sensitive. Create is **not idempotent** (duplicates allowed): list with `?q=` first.

## 5. Experiments

Base: `/api/v1/environments/{env}/experiments/`. Source: `views.py:368-677`, `serializers.py:277-521`, `services.py`.

### 5.1 Create

`POST /` (`views.py:430-462`, `serializers.py:351-452`)

```json
{
  "feature": 42,
  "name": "checkout_cta_copy",
  "hypothesis": "A clearer CTA lifts checkout completion",
  "metrics": [
    { "metric": 7, "expected_direction": "increase" },
    { "metric": 9, "expected_direction": "not_decrease" }
  ],
  "experiment_rollout": {
    "enabled": false,
    "rollout_percentage": 100,
    "feature_state_value": { "type": "string", "value": "Checkout" },
    "multivariate_feature_state_values": [
      { "multivariate_feature_option": 101, "percentage_allocation": 50 }
    ],
    "audience": { "match": "any", "segment_ids": [] }
  }
}
```

- `feature` is the Feature id and must already be multivariate (at least one MV option), else `400 "Experiments can only be created for multivariate flags."`.
- `experiment_rollout` is **required** (`serializers.py:412-415`). `enabled`, `rollout_percentage` (0-100), `feature_state_value` (**the control value**), `multivariate_feature_state_values` are all required; `audience` optional (max 1 segment).
- Weights: each variant gets `percentage_allocation`; control gets `100 - sum`. They apply **inside** the rollout: 20% rollout with a 50/50 split puts 10% in control and 10% in the variant.
- Flagsmith's own UI sends `enabled:false` then calls `start/` (`frontend/web/components/experiments/CreateExperimentWizard.tsx:132-170`). Flagsmith's coding-agent prompt sends `enabled:true`. Both work.
- `metrics` order is preserved on insert. The dashboard treats `experiment.metrics[0]` as primary (`frontend/web/components/experiments/constants.ts:71-73`; every results card uses it, nothing renders other metrics). The API gives **no ordering guarantee** (`ExperimentMetric` has no `Meta.ordering`), so attach the primary first and re-read to confirm.
- Side effect: on the first rollout, every variant's allocation on the **environment default** feature state is reset to 0 so identities outside the rollout get control (`services.py:1087-1112,1139-1140`).
- `201` returns the write serializer: `{id, feature:<int>, name, hypothesis, status:"created", created_at, updated_at, started_at:null, ended_at:null, rollout_decision:null, rollout_variant:null}` (`metrics` and `experiment_rollout` are write-only).
- Statuses: `201`; `400` validation; `403` gate; `409 {"detail":"An active experiment already exists for this feature."}` (any non-completed experiment on the same feature and environment).
- **Not idempotent.** List with `?q=<feature name>&status=created&status=running&status=paused` first.

### 5.2 Read, update, delete, list

| Method and path | Request | Response and statuses |
| --- | --- | --- |
| `GET /` | `status` (repeatable), `q`, `page`, `page_size` | `200 {count,next,previous,results:[ExperimentList],status_counts:{created,running,paused,completed}}` |
| `GET /{id}/` | none | `200 ExperimentDetail`; `404` |
| `PATCH /{id}/` | `{"name"?,"hypothesis"?}` only | `200 write object`; `400` if `feature`, `metrics` or `experiment_rollout` is sent. Use PATCH, not PUT. |
| `DELETE /{id}/` | none | `204` (soft delete, rollout override removed); `400 {"detail":"Cannot delete a running experiment. Pause or complete it first."}` |

`ExperimentDetail` (`serializers.py:455-521`):

```json
{
  "id": 3,
  "feature": {
    "id": 42, "name": "checkout_cta_copy", "type": "MULTIVARIATE", "initial_value": "Checkout",
    "multivariate_options": [
      { "id": 101, "uuid": "...", "type": "unicode", "string_value": "Buy now", "integer_value": null,
        "boolean_value": null, "default_percentage_allocation": 50, "key": "buy_now" }
    ]
  },
  "name": "...", "hypothesis": "...", "status": "running",
  "metrics": [ { "id": 11, "metric": 7, "metric_name": "...", "aggregation": "occurrence",
                 "direction": "up", "expected_direction": "increase", "created_at": "..." } ],
  "experiment_rollout": {
    "enabled": true, "rollout_percentage": 100,
    "feature_state_value": { "type": "string", "value": "Checkout" },
    "multivariate_feature_state_values": [ { "multivariate_feature_option": 101, "percentage_allocation": 50 } ],
    "audience": { "match": "any", "segments": [] }
  },
  "created_at": "...", "updated_at": "...", "started_at": "...", "ended_at": null,
  "rollout_decision": null, "rollout_variant": null
}
```

`experiment_rollout` is null until a rollout exists. Only the retrieve action returns it; list, start, pause, complete and rollout responses (`ExperimentList`) omit it. Per-metric `metric` is the Metric id; `id` is the attachment id.

### 5.3 Lifecycle actions

| Method and path | Request | Response and statuses |
| --- | --- | --- |
| `POST /{id}/start/` | empty | `200 ExperimentList` status `running`; `400 {"detail":"Unable to transition experiment status."}` for invalid transition (including starting an already running experiment) |
| `POST /{id}/pause/` | empty | `200` status `paused`; `400` unless currently running |
| `POST /{id}/complete/` | below | `200` status `completed`; `400` validation or invalid transition (from `created` or `completed`) |
| `PATCH /{id}/rollout/` | `experiment_rollout` object, all four fields required | `200 ExperimentList`; `400` |

Sources: `views.py:492-550`, `services.py:607-652,667-717,1115-1182,1257-1274`.

**start**: sets `started_at` only the first time, removes superseded rollout overrides of earlier completed or deleted experiments on the same feature, and if the rollout override is `enabled:false` rewrites it `enabled:true`. There is no check for a warehouse connection or for metrics.

**pause**: only changes status. The flag keeps serving variants, but the identities response only carries `metadata.experiment` for experiments in status `running` (`api/experimentation/feature_state_metadata.py:15-20`), so while paused `getExperimentFlag` stops recording exposures (derived, not run).

**complete** request:

```json
{ "rollout_decision": "variant", "rollout_variant": 101 }
{ "rollout_decision": "control" }
{ "rollout_decision": "disable" }
```

`rollout_variant` is **required iff** `rollout_decision=variant` and **forbidden otherwise**; it must be an option of the experiment's feature (`serializers.py:318-348`). Effects: sets `ended_at`, `rollout_decision`, `rollout_variant`; writes the **environment default** (`disable` -> `enabled:false`; `control` or `variant` -> `enabled:true` with every option weight 0 except the chosen variant at 100, so `control` means all variants 0); deletes the rollout segment override (segment kept). `enabled:true` is forced for control and variant even if the flag was off. Results become `is_final` only after a results computation with `as_of >= ended_at`, i.e. a refresh **after** completion.

ExPilot must map the prereg variation key to the MV option id via `feature.multivariate_options[].key` (from `GET /{id}/`).

### 5.4 Results and exposures

| Method and path | Response and statuses |
| --- | --- |
| `GET /{id}/results/` | `200 {"results": null \| ResultsObject}` |
| `POST /{id}/results/refresh/` | `202` empty body; `400 {"detail":"Cannot refresh results before the experiment starts."}`; `400 {"detail":"Results are final for this completed experiment."}`; `429 {"detail":"A refresh was requested recently. Try again later."}` plus `Retry-After: <int seconds>` |
| `GET /{id}/exposures/` | `200 {"exposures": null \| {as_of,last_error_at,refresh_requested_at,payload:{excluded_identities,timeseries:{granularity,points:[{bucket,new_identities:{variant:int}}]}},is_final}}` |
| `POST /{id}/exposures/refresh/` | same semantics as results refresh |

Sources: `views.py:552-643`, `tasks.py:72-116`, `models.py:232-271`, `dataclasses.py:96-138`.

Refresh semantics:

- The cooldown anchor is `refresh_requested_at` on the stored row, set at request time, per experiment, independent of exposures refresh. The very first request cannot 429. A refresh before start is 400, not 429.
- Allowed for running, paused and completed-but-not-final. Window computed: `[started_at, ended_at or now)`.
- `Retry-After` is DRF default behaviour (DRF 3.18.3 per `api/uv.lock`; the repo has no custom exception handler). UNVERIFIED at runtime.
- The computation runs as a task (section 8). A failed run keeps the last good payload and sets `last_error_at`.

**Polling protocol** (mirrors the dashboard, `frontend/web/components/experiments/results/resultsViewState.ts`): after `202`, poll `GET results/` every 10 s, give up after about 120 s. In flight while `refresh_requested_at > max(as_of, last_error_at)`. Success when `as_of` advances to at least the request time. Failure when `last_error_at > as_of`.

`ResultsObject` and payload:

```json
{
  "as_of": "2026-11-26T10:00:00Z",
  "last_error_at": null,
  "refresh_requested_at": "2026-11-26T09:59:58Z",
  "is_final": false,
  "payload": {
    "srm_p_value": null,
    "metrics": [
      {
        "metric_id": 7,
        "variants": {
          "control":  { "n": 500, "sum": 55.0, "sum_squares": 55.0 },
          "buy_now":  { "n": 498, "sum": 71.0, "sum_squares": 71.0 }
        },
        "inference": {
          "buy_now": { "lift": 0.29, "ci_low": 0.02, "ci_high": 0.56, "chance_to_win": 0.98 }
        },
        "conversions_timeseries": { "granularity": "hour", "points": [ { "bucket": "...", "converted_identities": { "control": 3 } } ] }
      }
    ],
    "exposures_timeseries": { "granularity": "hour", "points": [ { "bucket": "...", "new_identities": { "control": 40, "buy_now": 41 } } ] }
  }
}
```

- `payload` is null before the first computation finishes (the row exists after the first refresh request). `results` itself is null if nobody ever requested a refresh.
- `variants` is keyed by variant key and includes `control`. `n` excludes quarantined identities. `sum` is conversions for occurrence, event count for count, total value for sum. There is no precomputed mean: rate = `sum/n`.
- `inference` has one entry per **treatment** (never control). The entry is `null` below the floors (section 7.1).
- `conversions_timeseries` is null for non-occurrence metrics.
- `payload.metrics` order is not guaranteed; map by `metric_id`.

### 5.5 Experiment-attached metrics

Base: `/api/v1/environments/{env}/experiments/{experiment_id}/metrics/` (path kwarg is `experiment_experiment_id`; `views.py:680-730`). Plain array, not paginated. Object `{id, metric, metric_name, aggregation, direction, expected_direction, created_at}`.

| Method and path | Request | Response and statuses |
| --- | --- | --- |
| `GET /` | none | `200` array |
| `POST /` | `{"metric": <id>, "expected_direction": "..."}` | `201`; `400` for completed experiment, metric from another environment, or already attached |
| `PUT\|PATCH /{id}/` | `{"expected_direction"}` | `200` |
| `DELETE /{id}/` | none | `204`; `400 {"detail":"Cannot detach metrics from a completed experiment."}` |

### 5.6 Legacy endpoint to avoid

`GET /api/v1/environments/{env}/experiments/results/?feature=<name>` is an older trait-based analytics endpoint (`api/app_analytics/experiments.py`, mounted first at `api/environments/urls.py:193-196`). It is unrelated to `experiments/{id}/results/`.

## 6. Features and variations (what "create flag" means)

| Method and path | Request | Notes |
| --- | --- | --- |
| `POST /api/v1/projects/{project_id}/features/` | `{"name","initial_value":"<control value>","default_enabled":true,"description?"}` | `initial_value` is the **control** value. Do **not** pass `multivariate_options` here: nested `key` is read-only on this endpoint (`api/features/multivariate/serializers.py:30-33`), and unkeyed options record no exposures. Name must match `project.feature_name_regex` if set. Duplicate name fails (unique SQL index, `features/models.py:148-151`; exact error text not read). Look up with `GET .../features/?search=<name>` first. |
| `POST /api/v1/projects/{project_id}/features/{feature_id}/mv-options/` | `{"feature":11,"type":"unicode","string_value":"Buy now","key":"buy_now","default_percentage_allocation":0}` | **`feature` (the integer feature id) is REQUIRED in the body even though it is in the URL** (live-verified on v2.295.2: omitting it returns `400 {"feature":["This field is required."]}`; the earlier source reading missed that `MultivariateFeatureOptionSerializer.Meta.fields` adds a writable `feature`). `key` is a slug, unique per feature, and `control` is rejected (`"control" is a reserved variant key.`). **Always send `default_percentage_allocation: 0`**: it defaults to 100 and sibling allocations must sum to at most 100, so the second option otherwise fails with "Invalid percentage allocation". The first option flips the feature to `MULTIVARIATE` and creates a per-environment allocation row. Types: `unicode` with `string_value`, `int` with `integer_value`, `bool` with `boolean_value`. |
| `GET .../mv-options/` | | list (pagination shape UNVERIFIED) |
| `PATCH\|PUT /api/__future__/environments/{env}/features/{feature_id}/` | `{"environment_default":{"enabled","value":{"type","value"},"variants":[{"id","weight"}]},"segment_overrides":[...]}` | Experimental API used by flagsmith-cli. Refused when change requests are enabled. Cannot overwrite experiment-managed segment overrides. ExPilot does not need it for the core loop. |

Sources: `api/projects/urls.py:46,119-124`, `api/features/views.py:213-224`, `api/features/serializers.py:201-300`, `api/features/multivariate/serializers.py:63-130`, `api/features/multivariate/models.py:57-90`, `api/features/future/views.py`, `api/features/future/types.py`.

Discovery (paths and query params confirmed, response bodies **UNVERIFIED**): `GET /api/v1/projects/?organisation=<id>` (`api/projects/views.py:93-99`), `GET /api/v1/environments/?project=<id>` (`api/environments/views.py:112-127`), `GET /api/v1/environments/{env}/` (`views.py:88`).

## 7. Statistics, attribution and SRM

### 7.1 What Flagsmith computes (`api/experimentation/stats.py`, `services.py:474-509`)

Per treatment versus control, from `n`, `sum`, `sum_squares`:

```
mean      = sum / n
variance  = max(0, (sum_squares - sum^2 / n) / (n - 1))
lift      = (tMean - cMean) / cMean
var(lift) = tVar / (tN * cMean^2) + tMean^2 * cVar / (cN * cMean^4)
ci        = lift +/- 1.959963984540054 * sqrt(var(lift))        fixed 95%
chance_to_win = Phi(lift / se)    then 1 - chance_to_win if metric.direction == "down"
```

`se == 0` gives `ci_low = ci_high = lift` and `chance_to_win` 0.5, 1.0 or 0.0. `inference[variant]` is `null` if control is missing, if either arm has `n < 50`, if the metric is occurrence and either arm has `sum < 5`, if `n < 2`, or if control mean is `<= 0`. The docs list expected loss as "Not currently planned" and a frequentist engine as deferred (`docs/docs/experimentation/statistics.md`).

Cross-check guidance for ExPilot: for occurrence metrics `n` and `sum` are exact binomial counts, so a Beta-Binomial P(variant beats control) can be computed from the same numbers. Expect close agreement at moderate `n` and larger gaps at small `n` or extreme rates. Flag disagreement beyond a tolerance as a warning, not a failure. `chance_to_win` is already direction-adjusted.

### 7.2 Attribution (`api/experimentation/results_query.py:29-157`)

- Exposure: the earliest `$flag_exposure` event per identity for `feature_name == feature.name` in `[started_at, window_end)`. **Variant = event `value`.** An identity with more than one distinct value is **quarantined** (excluded from every arm, surfaced as `excluded_identities` in the exposures payload only). NULL counts as an empty string value.
- Conversion: event name equals `metric.definition.event`, same `identifier`, and `timestamp >= identity's first exposure`, inside the window.
- Per-identity value: occurrence 1 if any qualifying event else 0; count number of events; sum total of `float(value)` (non-numeric becomes 0); mean average of values.
- Count, sum and mean are not deduplicated (at-least-once delivery can inflate); exposures and occurrence are.
- Consequences for the simulator: events must be timestamped after the experiment started, within 10 days, and conversions must carry the same `identifier` as the exposure.

### 7.3 SRM (`services.py:342-356,421-471,1087-1112`, `stats.py:87-108`)

Flagsmith runs a chi-square on per-variant `n` against expected shares only if total identities is at least 100. Expected shares are each MV option's `percentage_allocation` on the **environment default** feature state divided by 100, control taking the remainder. Experiment creation resets every variant allocation on that default state to 0, so the expected shares become `{variant: 0.0, control: 1.0}`, and `srm_p_value()` returns `None` when any share is `<= 0` (`stats.py:99`; the unit test `test_stats.py:170-183` pins that behaviour). Conclusion: **`payload.srm_p_value` is expected to be `null`** for API or UI created experiments in v2.295.2. This is derived from source and not executed. ExPilot must compute SRM from `variants[*].n` against the pre-registered split (and, if it wants, the in-rollout shares).

## 8. SDK contract

### 8.1 Events on the wire (`nodejs-sdk@9.5.0 build/esm/sdk/events.js`)

- URL = `eventsApiUrl` (trailing slash normalised) + `v1/events`. Default `eventsApiUrl` is `https://events.api.flagsmith.com/` (Flagsmith Cloud). Setting only `apiUrl` does **not** move events.
- Self-hosted Flagsmith-DB mode: `eventsApiUrl = "<host>/api/"` gives `POST <host>/api/v1/events`. Using `<host>/api/v1/` yields `/api/v1/v1/events` (404).
- Headers: `X-Environment-Key`, `Content-Type: application/json; charset=utf-8`, `Flagsmith-SDK-User-Agent`, `User-Agent`.
- Body: `{"events":[{"event","feature_name","identifier","value","traits","metadata","timestamp"}]}`. `value` is always a string or null. `metadata` always contains `sdk_version`; exposures add `experiment_id`. `timestamp` is epoch ms at buffer time.
- Batching: flush every 10 s, buffer 1000, request timeout 3 s, up to 3 attempts, retry on 408/429/500/502/503/504 with jittered exponential backoff, batch kept for next flush on 408/429/502/503/504, dropped otherwise. 401/403 disables the processor permanently. Identical exposures in one flush window are deduplicated.
- JS client `@flagsmith/flagsmith` uses the same `v1/events` suffix (`index.js`: `ensureTrailingSlash(eventsApiUrl || default) + "v1/events"`).

### 8.2 `@flagsmith/nodejs` 9.5.0 (engines node >=20, ESM + CJS)

Minimum for experiments is **9.1.0**: I verified 9.0.3 lacks `getExperimentFlag` and `flushEvents`, and 9.1.0 has both. In 9.1.0 `close()` has no timeout argument.

```ts
import { Flagsmith } from '@flagsmith/nodejs'
const fs = new Flagsmith({
  environmentKey, apiUrl: 'http://localhost:8000/api/v1/',          // default https://edge.api.flagsmith.com/api/v1/
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: 'http://localhost:8000/api/', flushInterval?, maxBuffer?, requestTimeoutMs? },
  defaultFlagHandler: (name) => new DefaultFlag(undefined, false),  // otherwise evaluation errors throw
})
getExperimentFlag(featureName: string, identifier: string, traits?: Record<string, FlagsmithTraitValue | TraitConfig>): Promise<Flag | DefaultFlag>
trackEvent(event: string, opts?: { identifier?: string; value?: FlagsmithValue; traits?: ...; metadata?: Record<string, unknown> }): void   // sync, throws if events off or event starts with '$'
trackExposureEvent(featureName: string, opts: { identifier: string; value?; traits?; metadata? }): void
flushEvents(): Promise<void>        // there is NO flush()
close(timeoutMs?: number): Promise<void>
```

- `eventProcessorConfig` without `enableEvents` throws at construction.
- `getExperimentFlag` POSTs `{apiUrl}identities/` (remote evaluation, traits upserted) and records `$flag_exposure` **only if** `flag instanceof Flag && flag.enabled && flag.experiment?.inExperiment && flag.variant !== undefined`. Exposure `value = flag.variant`, `metadata.experiment_id = flag.experiment.id`, `traits` = the traits argument.
- `Flag`: `{value, enabled, isDefault, featureId, featureName, reason?, variant?: string, experiment?: {id:number,name:string,inExperiment:boolean}}`.
- `trackEvent` without `identifier` buffers `identifier: null`, which can never join an exposure.
- Sources: `build/esm/sdk/index.js:80-146,229-316,396-399`, `index.d.ts`, `types.d.ts:28-175`, `models.js:35-135`, `events.js`.

### 8.3 What the server must return for the SDK (for the mock)

`POST /api/v1/identities/` request `{"identifier","traits":[{"trait_key","trait_value"}]}`; response `200`:

```json
{ "identifier": "u1", "traits": [],
  "flags": [ { "feature": { "id": 42, "name": "checkout_cta_copy", "type": "MULTIVARIATE" },
               "enabled": true, "feature_state_value": "Buy now", "variant": "buy_now",
               "metadata": { "experiment": { "id": 3, "name": "checkout_cta_copy", "in_experiment": true } } } ] }
```

`variant` is null for non-multivariate features, `control` when the identity falls through to the control value, otherwise the option `key`. `metadata` is emitted only for a feature with a **running** experiment and not for identity overrides; `in_experiment` is true only when the winning state is the experiment's rollout segment override (`api/features/serializers.py:640-690`, `api/experimentation/feature_state_metadata.py:12-61`). The SDK requires `feature.id`, `feature.name`, `enabled`, `feature_state_value`.

`POST /api/v1/events` (also accepts trailing slash; `api/api/urls/v1.py:76-81`, `views.py:853-897`, `sdk_events.py`, `mappers.py`):

- Accepts only if the environment has a warehouse connection with `config == {"source":"flagsmith_database"}`, else `404 {"detail":"This environment does not store events in Flagsmith."}`.
- Per event validation: `event` string at most 256 chars, non-blank, `$` prefix reserved except `$flag_exposure`; `$flag_exposure` requires `feature_name`; `timestamp` must be an **integer** ms in the allowed window; `value` JSON at most 128 KiB; `traits` object at most 32 KiB; `metadata` at most 8 KiB. One bad event does not fail the batch.
- Responses: `202 {"accepted":n,"rejected":[{"index","error"}]}` if at least one accepted; `400 {"accepted":0,"rejected":[...]}` if none; `400 {"accepted":0,"rejected":[],"error":"events must be non-empty"}` for a missing or empty `events`; `413` text/plain `Failed to buffer the request body: length limit exceeded` over 2,097,152 bytes.

### 8.4 Other SDKs

- `@flagsmith/flagsmith` **12.6.0** (npm `latest`). **Not** the npm package `flagsmith`, which is legacy 10.0.0 with no experimentation API. Floor 12.4.0 is docs-stated (12.3.0 typings already contain `getExperimentFlag`, so the reason is UNVERIFIED).
  - `init({environmentID, enableEvents:true, eventProcessorConfig?:{eventsApiUrl,maxBuffer,flushInterval}, api?, identity?})`
  - `getExperimentFlag(featureName): IFlagsmithFeature | null`, **synchronous, no identifier** (uses the identified user)
  - `useExperiment(featureName): IFlagsmithFeature | null` from `@flagsmith/flagsmith/react`
  - `trackEvent(event, opts?): void`, `trackExposureEvent(featureName, opts?): void`, `flushEvents(): Promise<void>`, `close(timeoutMs: number): Promise<void>`
  - Sources: `types.d.ts:13-27,140-165,305-372`, `react.d.ts:28-37`.
- Python `flagsmith`: docs floor 6.3.0; the 6.2.0 wheel already has `get_experiment_flag`, so the floor reason is UNVERIFIED. Methods `get_experiment_flag(feature_name, identifier=...)`, `track_event`, `track_exposure_event`, `EventProcessorConfig(events_api_url, max_buffer_items)`. Signatures grepped only.
- Docs-only floors: Java `flagsmith-java-client` 8.2.0, Go `flagsmith-go-client/v5` 5.3.0, Flutter `flagsmith` 6.2.0 (`docs/docs/experimentation/run-an-experiment.mdx:26-70`).
- `flagsmith-cli` v2.0.0 (Go) offers `feature create`, `feature variant add --key --weight`, `flag update --weight` and a generic `flagsmith api <path>`. **No experiment, metric or warehouse commands.** ExPilot should call the Admin API directly.

## 9. Self-hosting

> **Live-verified against a real self-hosted Flagsmith 2.295.2** (docker, Postgres + task processor; smoke test of 2026-11-26). These facts override the source-reading above where they differ:
>
> - `POST .../mv-options/` **requires `feature` (integer) in the body**, else `400 {"feature":["This field is required."]}` (the first live blocker; section 3 corrected).
> - The Docker image tag has **no `v` prefix**: `docker.flagsmith.com/flagsmith/flagsmith:2.295.2` (`:v2.295.2` is "not found").
> - `POST /projects/` creates **no environments**; create one with `POST /environments/ {name, project}` (201).
> - `GET .../warehouse-connections/` is a **bare JSON array**. `POST` returns 201 with status `connected` immediately and `total_events_received: null`; after traffic it showed `total_events_received: 374` (300 exposures + 74 conversions), which is the server-side delivery check ExPilot's `simulate` uses (the SDK's `flushEvents()` resolving proves nothing).
> - `GET featurestates/?feature=<id>` is paginated `{count,next,previous,results}`. `POST /auth/users/` returns a `key`; the org Admin API key comes from `POST /organisations/{id}/master-api-keys/`.
> - `GET .../results/` answers `{results:{as_of,last_error_at,refresh_requested_at,is_final,payload}}` and `srm_p_value` was `null`, as predicted.
> - After `complete/`, `as_of` is pinned to `ended_at`, so it is EARLIER than a later `refresh_requested_at`: poll on `is_final`.

- **Experimentation is available in self-hosted OSS and Enterprise, with no licence or plan gate** (`api/experimentation/services.py:138-141` returns available when not SaaS; `docs/docs/experimentation/self-hosting.md:14-17`). It is labelled Beta.
- Env vars (API):
  - `EXPERIMENTATION_ENABLED=true` (default false; without it all experimentation admin endpoints are 403). Already set in stock `docker-compose.yml:37-39`.
  - `WAREHOUSE_CREDENTIALS_SECRET` (defaults to `DJANGO_SECRET_KEY`; irrelevant for Flagsmith-DB mode which stores no credentials).
  - `TASK_RUN_METHOD`: default `SEPARATE_THREAD`; compose sets `TASK_PROCESSOR` and runs a `flagsmith-task-processor` service (`run-task-processor`, port 8001). Refresh tasks go through this. With `TASK_PROCESSOR` and no processor running, `refresh_requested_at` is set but `as_of` never advances (derived).
  - `EXPERIMENTATION_CLICKHOUSE_URL`: only for the SaaS managed warehouse, used when an environment has **no** connection. Unset self-hosted, so results fail (`last_error_at` set) without an explicit connection (`api/experimentation/services.py:377-404`, `settings/common.py:1558-1563`).
  - `DATABASE_URL` must be PostgreSQL for the Flagsmith-DB warehouse.
- Stock compose (`docker-compose.yml`): postgres 15.5, migrate-db, flagsmith (8000), flagsmith-task-processor (8001). It has **no ClickHouse, Kafka or ingestion service**, contrary to the sentence in `self-hosting.md` that says the compose runs every experimentation service with a local ClickHouse. Events land in the API's own Postgres table (model `SDKExperimentationEvent`, migration `0019_add_sdk_experimentation_event`).
- Your-own-warehouse mode (ClickHouse, Databricks, Postgres, Snowflake) needs Flagsmith's separate ingestion-server, Kafka and warehouse-delivery. Not read, out of scope for the demo.
- URLs for a local instance: Admin and SDK `apiUrl` `http://localhost:8000/api/v1/`; SDK events URL `http://localhost:8000/api/`.
- **Audit log**: `GET /api/v1/audit/` filters `created_date >= now - audit_log_visibility_days`. The free plan metadata (`organisations/subscriptions/metadata.py:15`, `constants.py:38-42`) defaults to 0, and a self-hosted install without an enterprise licence gets that free metadata (`organisations/models.py:473-492`), so the endpoint returns zero rows. Enterprise licence gives `None` (unlimited). The spec assumption is confirmed. Experiment actions are still written as `AuditLog` rows, just not visible.

## 10. Canonical flows

**Preflight checks that map to this contract**

1. `GET warehouse-connections/` is non-empty and `status == connected` (self-hosted `config == {"source":"flagsmith_database"}`).
2. Target repo dependency: `@flagsmith/nodejs >= 9.1.0`, or `@flagsmith/flagsmith >= 12.4.0`, or `flagsmith (py) >= 6.3.0`.
3. SDK events URL: `eventProcessorConfig.eventsApiUrl` ends with `/api/` and does not end with `/api/v1/` (check the events option, not `apiUrl`).
4. Every MV option has a non-null `key` that is not `control`.
5. Variation keys in code equal the prereg keys; the control label is the literal `control`.
6. Metric event names are tracked in code (case-sensitive).

**Create and launch**: `POST projects/{pid}/features/` -> `POST mv-options/` per variant (weight 0) -> `POST experiment-metrics/` (reuse if present) -> `POST experiments/` (primary metric first, `experiment_rollout.enabled:false`) -> **Gate 1** -> `POST experiments/{id}/start/`.

**Readout**: `POST results/refresh/` (handle 429 `Retry-After`, 400 not-started) -> poll `GET results/` -> recompute locally from `payload.metrics[].variants`.

**Close**: `GET experiments/{id}/` to map key to option id -> **Gate 2** -> `POST complete/` -> optionally one more `results/refresh/` to freeze final results (subject to the 5-minute cooldown).

## 11. Where the product SPEC is wrong or incomplete

1. **Refresh/readout**: refresh returns `202` with no body and is async; ExPilot must poll `GET results/`. (Cooldown 300 s, `429` with `Retry-After`, body `{detail}` confirmed; a pre-start refresh is 400.)
2. **Stats model**: Flagsmith uses a normal approximation, `chance_to_win` is pairwise versus control, there is no expected loss. ExPilot's Beta-Binomial is an independent method, so the "disagreement" cross-check needs a tolerance and wording that does not call Flagsmith wrong.
3. **SRM**: `>=100` identities matches, but Flagsmith's own `srm_p_value` is expected to be `null` for rollout-created experiments. No SRM cross-check is possible.
4. **Floors**: 50 identities per arm applies to all aggregations; 5 conversions applies only to occurrence metrics; both apply to control as well.
5. **Metric model**: aggregation is `count|sum|mean|occurrence`; `direction` is `up|down|informational`; the per-experiment label is `expected_direction`. No tolerance, guardrail or primary flag exists in the API. `metrics[0]` is primary only in the dashboard, and the API does not guarantee order.
6. **`complete/`**: payload is `{rollout_decision, rollout_variant?}` with the **numeric option id**; it does roll out by rewriting the environment default, forcing `enabled:true` for control or variant.
7. **Idempotency**: nothing is idempotent or upsertable. Experiment create 409s on any non-completed experiment per feature and environment. ExPilot's "idempotent" step is read-then-create.
8. **Creation shape**: `experiment_rollout` is required on create; weights live there; `default_percentage_allocation` defaults to 100; `control` is reserved only on the mv-options endpoint; keys cannot be set via the nested options on feature create; MV option types are `unicode|int|bool` whereas rollout and complete types are `string|integer|boolean`.
9. **SDK names**: Node `flushEvents()` (not `flush`), `close(timeoutMs?)`, async `getExperimentFlag(feature, identifier, traits?)`, sync `trackEvent(event, {identifier,value,traits,metadata})` that throws on `$` prefix; exposures need `enabled`, `inExperiment` and `variant` from the identities response.
10. **JS package**: `@flagsmith/flagsmith` 12.6.0, not `flagsmith` (10.0.0 legacy). JS `getExperimentFlag(featureName)` is sync and has no identifier argument.
11. **Events URL**: `/api/` rule confirmed, but it is a separate SDK option defaulting to Flagsmith Cloud; setting only the API URL silently ships events to Cloud.
12. **Lifecycle**: statuses are lowercase with initial `created`; `complete` only from running or paused; `pause` does not stop traffic.
13. **Warehouse**: required for self-hosted but **not enforced** by create or start; without one the results task fails. Self-hosted OSS path is `postgres` plus `{source:flagsmith_database}`; one connection per environment (409). The managed Flagsmith warehouse is SaaS only.
14. **Audit rationale**: confirmed.
15. **Docs vs compose**: the stock compose does not run ClickHouse or an ingestion service; Postgres plus task processor is enough for the Flagsmith-DB path.
16. **Name collision**: legacy `experiments/results/?feature=` endpoint is unrelated.

## 12. UNVERIFIED

- Nothing here was executed against a live Flagsmith; no Django code was run.
- `Retry-After` header presence and format (DRF default handler, library source not read).
- Exact HTTP status for a bad Admin `Api-Key` (401 vs 403) and for a bad SDK key (derived 403).
- Whether the API blocks flag or variant edits while an experiment runs (docs say locked; no API enforcement found, probably UI-only).
- Identity bucketing algorithm for the rollout percentage and variant weights (the mock may use its own deterministic hash).
- Response bodies of projects list, environments list or retrieve, and mv-options list.
- Whether PUT on experiments works (use PATCH).
- Python SDK bodies, and the Java, Go and Flutter SDKs; the Python (6.3.0) and JS (12.4.0) floors are docs-stated only.
- Flagsmith ingestion-server and warehouse-delivery repos (own-warehouse path).
- Mean-metric handling for identities with no qualifying events (dialect SQL not traced).
- `flagsmith_schemas.api` package (identities response was derived from serializers and the Node SDK parser).
