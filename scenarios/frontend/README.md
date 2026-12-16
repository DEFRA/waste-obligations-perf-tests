# waste-obligations-perf-tests — Frontend browser tests

The browser tests cover certificates and statements of compliance (CSoC),
PRNs and obligations. Run them through the [root entrypoint](../../README.md)
so the workloads share one run lease.

| Root profile | Browser work |
| --- | --- |
| `all` | After k6, run CSoC Lighthouse audits then scheduled CSoC journeys |
| `lighthouse` | CSoC audits only |
| `browser-load` | Scheduled CSoC submissions and cancellations |
| `prn-obligations` | PRN and obligations audits then scheduled iterations |
| `prn-obligations-lighthouse` | PRN and obligations audits only |
| `prn-obligations-browser-load` | Scheduled sets of PRN and obligations journeys |
| `group` | Run both browser loads concurrently with `LOAD_TEST_PROFILES=browser-load,prn-obligations-browser-load` |
| `unsubmitted-journey` | Polling and submit/cancel cycles with their own eligibility and timing rules |

## What it audits

Playwright signs in via DefraID (using the same flow as
`waste-obligations-journey-tests`), walks the CSOC click-through, and runs a
Lighthouse desktop and mobile `navigation`-mode audit against each captured
URL for both account types. The Direct Producer steps are:

| Step | How reached                                                                                      | Heading checked |
| --- |--------------------------------------------------------------------------------------------------| --- |
| `direct-producer-about` | `signIn()` navigates straight to `/compliance/producer/<orgId>/certificate?year=YYYY` after auth | "About your certificate of compliance" |
| `direct-producer-submission` | Click "Continue" on the About page                                                               | "Check and submit your YYYY certificate of compliance" |
| `direct-producer-view` | Fill the full-name field and click "Confirm and submit"                                          | "YYYY certificate of compliance" (view page) |
| `direct-producer-success` | `page.goto('/compliance/producer/<orgId>/certificate/success?year=YYYY')`                        | "YYYY certificate of compliance" (success page) |

Each run performs a real backend submission. To keep it re-runnable, the
runner cancels any existing non-cancelled declarations for each audited
organisation/year (see [Declaration cleanup](#declaration-cleanup)). The CSO
flow follows the corresponding `cso-about`, `cso-submission`, `cso-success`,
and `cso-view` statement pages.

## Layout

```
scenarios/frontend/
├── lib/
│   ├── config.js        baseUrl, backendBaseUrl, producer step list, audit options, threshold floor
│   ├── auth.js          signInAs(page) — mirrors journey-tests auth.setup.js
│   ├── api-reset.js     PATCH-to-Cancelled helper (mirrors journey-tests API helper)
│   └── report-index.js  writes results/index.html (score + LCP/FCP/SI/TBT/CLS table)
└── tests/
    └── csoc-flow.js     reset → auth → walk flow → audit each captured URL
```

Per-step output: `results/<step>/report.html` + `report.json`. Top-level
`results/index.html` aggregates scores across all steps.

## Local runs

Use the [root instructions](../../README.md) to configure the target, credentials
and stub. With host Node, install the frontend dependencies using `npm ci` in
this directory. For Docker, build from the repository root so the image
includes the shared scheduler and run lease helpers. Build the frontend-only
image from that same root with `docker build -f scenarios/frontend/Dockerfile .`. Keep profile selection
in the root configuration. A separate frontend `env.sh` can override values
passed by the root runner.

## Scheduling browser journeys

Set one rate and duration to repeat a known load, or supply a series of
stages in one run. The number of available users limits simultaneous work.
The schedule controls when work starts, even if the previous journey finishes
early.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `LOAD_TEST_RATE_PER_MINUTE` | 40 | CSoC journeys started per minute |
| `LOAD_TEST_PRN_RATE_PER_MINUTE` | 5 | PRN iterations started per minute |
| `LOAD_TEST_DURATION_MS` | 900000 | 15 minutes per browser load |
| `LOAD_TEST_USER_COUNT` | 40 | CSoC slots unless overridden by the environment |
| `LOAD_TEST_PRN_USER_COUNT` | 40 | PRN slots |
| `LOAD_TEST_CSO_PERCENTAGE` | 75 | Percentage of slots assigned to compliance schemes |
| `LOAD_TEST_THINK_MIN_MS`, `LOAD_TEST_THINK_MAX_MS` | 1000, 3000 | Random pause between actions, in milliseconds |

Without overrides, a grouped run schedules 600 CSoC journeys and 75 PRN
iterations over the same 15 minutes. Each PRN iteration includes a CSV
download. To test a stepped load, set the following in the root configuration.

```sh
export LOAD_TEST_STAGES=2@60,5@120,10@120
```

Each pair specifies starts per minute and duration in seconds. This example
schedules 2, 10 and 20 starts respectively. The first start is due at the
beginning of each stage. A partial final interval counts as a start. The
stage list overrides the single rate and duration for each selected browser
load. In a group the same list applies to both browser members, so the
example schedules 64 starts in total. Set `LOAD_TEST_PRN_STAGES` in the
group configuration to give PRN a separate schedule, or clear both stage
lists to use independent fixed rates. The runner rejects duplicate workloads,
including a group containing both `all` and `browser-load`.

Each load writes `arrival-plan.html` and `arrival-plan.json` in its own results
directory (`load-test/` or `prn-obligations-load/`). Check planned, started,
missed, completed and failed counts before comparing latency. Work finishing
after a stage boundary counts towards the stage where it started. Peak
in-flight work includes overlap from earlier stages. Missed starts fail the
run. The runner never sends a backlog to catch up.

Pauses occupy a slot but stay outside step timings. Set both pause limits to
zero for a short wiring check. The iteration-count and initial-jitter
settings no longer control these loads. Lighthouse audits do not use the
arrival plan. The combined `unsubmitted-journey` profile keeps its own
scheduler, including `LOAD_TEST_JOURNEY_RATE_PER_MINUTE` and
`LOAD_TEST_JOURNEY_CONCURRENCY`.

## Environments

`ENVIRONMENT` selects the frontend host:

| Value | URL |
| --- | --- |
| `dev` | `https://waste-obligations-frontend.dev.cdp-int.defra.cloud` |
| `tst1` | `https://waste-obligations-frontend.tst.cdp-int.defra.cloud` |
| `perf-test` | `https://waste-obligations-frontend.perf-test.cdp-int.defra.cloud` (default) |

For any environment not in this table, set `EPR_BASE_URL` directly.

## Authentication

Mirrors `waste-obligations-journey-tests/auth/auth.setup.js`: goto
`/report-data` → wait for B2C redirects → branch on the `/error` path
(click "Sign in") → fill email/password → submit → wait for
"Account home -" heading.

The journey-tests **does not** ship credentials with the repo; the same
applies here. Provide them via `env.sh` locally or via CDP Portal-injected
env vars in production runs.

## Declaration cleanup

`lib/api-reset.js` cancels every non-cancelled declaration for each seeded
organisation included in the Lighthouse profile for the configured obligation
year (default 2026). CSoC browser load cancels declarations on the allocated
organisation at the end of each journey. It mirrors
`waste-obligations-journey-tests/utils/waste-obligations-api.js` — same
backend endpoints, same basic-auth credentials.

For `PROFILE=browser-load` or `PROFILE=all`, provide the variables for each
account type included in the configured mix (see `env.sh.template`):

| Var | Purpose |
| --- | --- |
| `EPR_ORG_ID` | Direct-producer organisation used to enter the authenticated flows; Lighthouse declarations are reset here |
| `WASTE_OBLIGATION_CSO_ORG_ID` | Seeded compliance-scheme external ID used to enter the authenticated statement flow |
| `EPR_USER_EMAIL` / `EPR_USER_PASSWORD` | Direct-producer login credentials |
| `EPR_CSO_USER_EMAIL` / `EPR_CSO_USER_PASSWORD` | Compliance-scheme login credentials |
| `WASTE_OBLIGATION_USERNAME` / `WASTE_OBLIGATION_PASSWORD` | Backend basic-auth |
| `WASTE_OBLIGATION_SUBMITTER_ID` / `WASTE_OBLIGATION_SUBMITTER_EMAIL` | User stamped on the cancellation |

Optional:

| Var | Default |
| --- | --- |
| `EPR_BACKEND_BASE_URL` | `https://waste-obligations.{env}.cdp-int.defra.cloud` derived from `ENVIRONMENT` |

`PROFILE=lighthouse` requires both Direct Producer and CSO credentials and
their seeded organisation IDs. Run it through the repository-root entrypoint
so it participates in the Azure-stub run lease that serialises all profiles.

## Browser load-test allocations

`tests/csoc-load-test.js` authenticates once for each user type and shares each
browser session with that type's virtual users. Before those users start, it
calls the Azure stub's load-test session endpoint, which resets prior
allocations and creates exactly the requested direct-producer and
compliance-scheme organisation allocations.

Set `EPR_AZURE_STUB_BASE_URL` to the stub host. `LOAD_TEST_USER_COUNT` defaults
to `40` and `LOAD_TEST_CSO_PERCENTAGE` defaults to `75`, so the default run
creates 10 direct-producer and 30 compliance-scheme virtual users. The runner
adds `X-EPR-Load-Test-Session=<run-id>:<user-index>` to each browser context and
uses that type's allocated organisation ID for its journey.
Each scheduled start has a fixed slot in the producer and scheme rotation. The
slot remains busy until declaration cleanup finishes. If its slot is
still busy the runner records a missed start. For each stage and account
type, the journey P95 threshold applies to the sum of the four measured
steps of each successful journey. The defaults are 3000 ms each, configured
with `LOAD_TEST_DP_JOURNEY_P95_MS` and `LOAD_TEST_CSO_JOURNEY_P95_MS`.

The producer session starts on the seeded direct-producer organisation; the
scheme session starts on the seeded compliance-scheme external ID. The latter
then follows the statement route, including the Regulation 43 confirmation.
At 0% or 100%, the unused account type does not need credentials or a seeded
organisation ID and is not authenticated.

The target frontend deployment must set
`LOAD_TEST_HEADER_FORWARDING_ENABLED=true`; outside the load-test environment
the default remains disabled and the browser header is ignored.

Both applications must use the route groups exposed by the Azure stub. For a
stub host `https://stub.example`, configure:

| Application | Setting | Value |
| --- | --- | --- |
| Frontend | `BACKEND_ACCOUNT_API_BASE_URL` | `https://stub.example/epr-backend-account-microservice/api/` |
| Frontend | `WASTE_ORGANISATIONS_API_BASE_URL` | `https://stub.example/waste-organisations` |
| Waste Obligations | `WasteOrganisations__BaseAddress` | `https://stub.example/waste-organisations/` |
| Waste Obligations | `PrnCommonBackend__BaseAddress` | `https://stub.example/epr-prn-common-backend/` |
| Waste Obligations | `PrnCommonBackend__TokenEndpoint` | `https://stub.example/oauth2/v2.0/token` |

The trailing slash on the two Waste Obligations base addresses is required:
that service uses relative downstream paths. The stub does not validate client
credentials, but the corresponding required configuration values must still be
present for each application to start.

The Azure stub stores one active allocation set. The root runner obtains a
matching run lease before initialising it, releases it in its exit handler, and
renews the lease while the selected profile runs. Do not invoke this frontend
entrypoint directly against a shared stub; use the repository-root entrypoint
so K6, Lighthouse and browser-load share that coordination.

## Accept & Reject PRNs and Manage Obligations

Three profiles cover the CDP rebuild's PRN and obligations pages with the same
two measures as CSoC: Lighthouse desktop and mobile audits per page, and a
browser load test that times each step.

| `PROFILE` | Runs |
| --- | --- |
| `prn-obligations` | `prn-obligations-lighthouse`, then `prn-obligations-browser-load` |
| `prn-obligations-lighthouse` | `tests/prn-obligations-flow.js`: Lighthouse for the Direct Producer and Compliance Scheme accounts |
| `prn-obligations-browser-load` | `tests/prn-obligations-load-test.js`: each scheduled iteration runs every journey |

The journeys are in `lib/prn-obligations-steps.js`:

| Journey | Steps |
| --- | --- |
| `manage-obligations` | Choose a year, submit the configured year and verify the account and year, Manage Obligations page with the CSoC tile, material calculation page, compliance record, next year's page (1 December to 31 January only) |
| `prns-list` | Accept/Reject PRNs list, material filter, sort, one CSV request per iteration (browser only) |
| `choose-year-to-accept` | Choose a year for a December waste note (1 December to 31 January only) |
| `accept-prn` | PRN page awaiting acceptance, Are you sure?, accepted confirmation |
| `reject-prn` | Reject this PRN?, rejected confirmation |
| `accept-selected-prns` | Two notes ticked on the list, check selection, accepted selection |
| `session` | Once per browser run after the load finishes, check Cookies, sign-out and clear-session |

**Production coverage, 5–12 December 2026.** The obligations year picker
accounted for 287 of 917 PRN and obligations responses. It is separate from
the seasonal choice when accepting a note. The `obligations-home` timing now
includes submitting the year and following the redirect. Recount responses
per iteration before comparing requests per minute with previous runs.

Of ten observed CSV requests, seven used the selected year and three used
the 2025 compliance record. Each block of ten scheduled starts follows this split in schedule order. Missed starts can change the observed mix. Short runs may
omit a variant. Both exports use the download threshold. The expected
empty-year page counts as skipped and contributes no file timing.

Sign-in exercises the OIDC callback. The session checks decline analytics
when the form is available and stop at the frontend's logout redirects.
They use separate signed-in sessions, with one extra login for a single user.
The runner measurement for the journey loop ends before these checks.
The declaration profiles cover certificate and statement journeys.
Route counts do not establish individual click sequences. Health checks
and operational admin reads are outside this browser workload.


A page offered only in the December window is recorded as SKIPPED, with the
reason, at other times; it doesn't fail the run.

**Notes awaiting acceptance.** Accept, reject and accept selected change notes,
so each journey claims its own from `lib/prn-pool.js`, which reads the
organisation's notes awaiting acceptance through the Waste Obligations API
once. No two journeys change the same note. One scheduled iteration uses four
notes; the run stops before starting if an organisation has too few.

**LOCAL** (`ENVIRONMENT=local`): `lib/local-prn-data.js` records the accounts'
notes in the epr-local-environment PRN database, adds
`LOCAL_PRNS_PER_ACCOUNT` (default 300, or more if the run needs it) notes
awaiting acceptance to each (a third PERNs, every material, a tenth December
waste), and after the run deletes them and puts the accounts' own notes back.
It runs `sqlcmd` in `LOCAL_SQL_CONTAINER` (default
`epr-local-environment-sqledge-1`). Set `LOCAL_PRN_SEED=false` to use the data
as it is.

**perf-test**: the PRN common backend there is the Azure stub, so these
profiles need the stub to serve PRN search, read and status for the seeded
accounts and every load-test allocation, and the frontend needs
`FEATURE_MANAGE_OBLIGATIONS=true` and `FEATURE_SHOW_PRNS=true`. The browser
load test gives **each user its own organisation**: it asks the stub for one
allocation per user (as the CSoC load test does), the user signs in as the
seeded login and sends that allocation's `X-EPR-Load-Test-Session` header, and
accepts and rejects only that organisation's notes. Users of one scheme
accepting at the same time are not covered. On LOCAL there are no
allocations, so every user of an account works on the account's organisation.

A scheduled iteration runs all six journeys. Users take turns in a fixed
rotation that spreads producer and scheme starts across the run. A user
signs in on their first turn and keeps a separate session. If that user is
still busy at the next scheduled turn, the start is missed. A faster user
cannot take the turn and consume another organisation's notes.

With the default 75 starts across 40 users, 35 users need eight available
non-December notes each. The other five need four each. The runner skips
note checks for users without a turn. LOCAL shares a pool per account.

The run fails on a failed step or when a step exceeds its P95 threshold
within any stage. The page threshold is `LOAD_TEST_PRN_STEP_P95_MS` (default
3000 ms). The CSV threshold is `LOAD_TEST_PRN_DOWNLOAD_P95_MS` (default
10000 ms).

### Optional CDP traces

Failed declaration and PRN steps and slow or failed pre-load downloads retain
`traceId`, `traceTime` (Unix milliseconds) and `httpStatus` when the response
includes a valid `x-cdp-request-id`. Missing, invalid or conflicting IDs leave
these fields absent. Repeated identical IDs count as one. The tests do not
send trace headers or query logs.

### Comparing browser load runs

`LOAD_TEST_BROWSER_CONTEXT_MODE=journey` (default) starts a fresh browser context
and page from the user's signed-in state for each journey. Use
`LOAD_TEST_BROWSER_CONTEXT_MODE=user` to keep one page and context per user
across journeys and iterations. This preserves cookies and warms the browser
cache. A failed journey discards that context. Each user still gets a separate
session and runs the same steps, including CSV downloads.

Compare runs with the same context mode, user mix, data and runner resources.
Use **Download PRN journey stats and timings** in the browser report or
the main report. The JSON includes user slots, stage results, context mode,
per-step results and `meta.capacity`. Sampling starts at schedule release
and includes first-turn sign-ins, pauses and the final journeys. It ends
before session checks. The main report also offers whole-profile stats.

Step P95 covers the action through to page readiness. TTFB P95 uses the
final successful navigation request only. It excludes earlier redirects,
clicks and rendering. Downloads have no navigation TTFB. Compare these
percentiles separately and check proxy logs before attributing delays to a
service. The two percentiles can come from different samples.

Results: `results/prn-obligations-lighthouse/` (per-step `report.html`, an
`index.html` of scores and `results.json`) and `results/prn-obligations-load/`
(`index.html` with P50, P95, P99 and max per stage, account and step, and
`load-test-results.json` with every timing).

## Performance floor

`PERFORMANCE_FLOOR` (default `0.5`) is the minimum Lighthouse `performance`
category score (0-1 range) for the run to exit zero. Any step below the
floor causes a non-zero exit code so CDP Portal surfaces the regression.

## Pipeline

The pipeline builds the root Dockerfile. Use the CDP Portal **Profile** field
to select a workload from the table above.

### Interrupted LOCAL runs

The frontend keeps its pending database snapshot under
`scenarios/frontend/.local-prn-recovery/snapshot.json`, outside report output.
Successful restoration removes it. A group waits for child cleanup and the
root runner retries a pending restoration for that run after the supervisor
has stopped the processes. A failed restore retains the snapshot and prevents
a new seed. Check that the database and run match before manually recovering.
Older releases left `local-prn-snapshot.json` inside reports. Archive any
such snapshot before starting a new run.
