# waste-obligations-perf-tests — Backend (K6)

K6 API tests. Each endpoint has a `baseline` smoke (1 VU, 1 iteration) and a
`load` test using the **open model** (`constant-arrival-rate`) at a fixed RPS
target. Get/search endpoints are driven at **20 req/s**, create/update at
**10 iter/s** (POST + PATCH + GET lifecycle per iteration).

When `TEST_SCENARIO=all`, the runner is **gated**: every baseline runs first,
and the **first failing baseline aborts the run** before any load test starts.
Single-scenario invocations (`TEST_SCENARIO=path/to/file.js`) bypass the gate.

## Layout

```
scenarios/backend/
├── lib/
│   ├── config.js       baseUrl, headers, org-id picker, think-time
│   ├── payloads.js     POST create + PATCH update bodies
│   └── summary.js      handleSummary → HTML + JSON + JUnit
└── tests/
    ├── get-obligations/{baseline,load}.js
    ├── get-compliance-declarations/{baseline,load}.js
    ├── create-compliance-declaration/{baseline,load}.js
    ├── search-compliance-declarations/{baseline,load}.js
    └── get-unsubmitted-organisations/{baseline,scenario-a-load,scenario-b-stress,spike,capacity}.js
```

## Local run (host k6)

1. Install k6 — `brew install k6` (macOS) or follow https://k6.io/docs/get-started/installation/.
2. Copy `env.sh.template` → `env.sh` and fill in
   `WASTE_OBLIGATION_USERNAME` / `WASTE_OBLIGATION_PASSWORD`.
3. Run the suite:
   ```sh
   ./entrypoint.sh
   ```
   Or a single scenario:
   ```sh
   TEST_SCENARIO=get-compliance-declarations/baseline.js ./entrypoint.sh
   ```

Reports land in `results/<scenario>/summary.html` (k6-reporter), `summary.json`,
`junit.xml`. The entrypoint writes an aggregating `results/index.html` —
counter cards (scenarios passed, total requests, mean p(95), overall fail rate),
the per-scenario summary table, and Chart.js bar charts comparing latency,
throughput, failure rate, and check pass rate across scenarios. Chart.js, CSS,
and JS are vendored under `lib/report/` and copied alongside the HTML, so the
report works offline (file://) and survives S3 upload. Opens in the browser
when `CI=false`.

## Local run (Docker)

```sh
docker build -t waste-obligations-k6 .
docker run --rm \
  -e ENVIRONMENT=dev \
  -e CI=false \
  -e WASTE_OBLIGATION_USERNAME=... \
  -e WASTE_OBLIGATION_PASSWORD=... \
  -v "$(pwd)/results:/opt/perftest-k6/results" \
  waste-obligations-k6
```

## Scenarios

| Scenario | Profile | Endpoint |
| --- | --- | --- |
| `get-obligations/baseline.js` | 1 VU, 1 iter | `GET /organisations/{orgId}/obligations?obligationYear=2026` |
| `get-obligations/load.js` | 20 req/s, 1 min | same path; p(95)<2000ms |
| `get-compliance-declarations/baseline.js` | 1 VU, 1 iter | `GET /organisations/{orgId}/compliance-declarations?obligationYear=2026` |
| `get-compliance-declarations/load.js` | 20 req/s, 1 min | same path with full filter set; p(95)<2000ms |
| `create-compliance-declaration/baseline.js` | 1 VU, 1 iter | POST → PATCH → GET full lifecycle |
| `create-compliance-declaration/load.js` | 10 iter/s, 1 min | same lifecycle (30 req/s total); p(95)<2000ms on every request |
| `search-compliance-declarations/baseline.js` | 1 VU, 1 iter | `GET /compliance-declarations?obligationYear=2026` |
| `search-compliance-declarations/load.js` | 20 req/s, 1 min | same path with full filter set; p(95)<2000ms |
| `get-unsubmitted-organisations/baseline.js` | 1 VU, 1 iter | Unsubmitted page 1, all status/shape/row checks pass |
| `get-unsubmitted-organisations/scenario-a-load.js` | 10 req/min, 3 min | One unsubmitted GET per iteration, rotating pages of 100; p(95)<2000ms |
| `get-unsubmitted-organisations/scenario-b-stress.js` | 40 req/min, 5 min | Same paged reads; p(95)<2000ms |
| `get-unsubmitted-organisations/spike.js` | ramp to 240 req/min over 5s, hold 10s | Same paged reads; spikeThresholds (p(95)<4000, fail<5%) |
| `get-unsubmitted-organisations/capacity.js` | 40 → 80 → 120 req/min ramp (6 min) | Same paged reads; checks > 0.5 and zero dropped iterations |

Unsubmitted scripts use `LOAD_TEST_OBLIGATION_YEAR` (default 2026 standalone).
For seeded data and concurrent hydration/submit/cancel activity, use the root
`PROFILE=unsubmitted-journey` entrypoint. It starts a baseline and repeated A/B
rounds immediately after stub initialisation, in addition to the existing
polling and browser work. See the root README for configuration logging,
`results/get-unsubmitted-organisations/` reports and local smoke overrides.
Arrival-rate tests fail on any dropped iteration. Spike and capacity remain standalone selections. A/B latency gates use p95;
checks validate successful, structurally valid responses and permit pending
hydration metrics. Failed thresholds remain failures in the aggregate report,
while check failures below a phase's allowed threshold are tolerated.

## Authentication

`entrypoint.sh` base64-encodes `$WASTE_OBLIGATION_USERNAME:$WASTE_OBLIGATION_PASSWORD`
into `AUTH_TOKEN`, exported to k6. Scenarios send
`Authorization: Basic ${__ENV.AUTH_TOKEN}` via `lib/config.js`.

## CI

`.github/workflows/k6-perf-tests.yml` installs k6, runs the suite against the
selected `environment` input, and uploads `scenarios/backend/results/` and
`junit.xml` as workflow artifacts. JUnit results are surfaced via
`mikepenz/action-junit-report`.

Triggers:

- `workflow_dispatch` — pick `environment` (default `dev`) and `test_scenario`
  (default `all`).
- `push` to `main` touching `scenarios/backend/**` — runs the full suite
  against `dev`.

Secrets required: `WASTE_OBLIGATION_USERNAME`, `WASTE_OBLIGATION_PASSWORD`.
