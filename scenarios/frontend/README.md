# waste-obligations-perf-tests — Frontend browser tests

Lighthouse performance audits and browser load tests for the CSOC submission
flows. Sits alongside the K6 API tests at `../backend/`.

`PROFILE` selects what this frontend entrypoint runs:

| `PROFILE` | Runs |
| --- | --- |
| `all` (default) | Lighthouse for each account type in the mix, then browser load |
| `lighthouse` | Direct Producer and CSO Lighthouse audits only |
| `browser-load` | Stub-initialised browser load test only |

The root repository entrypoint also accepts `PROFILE=k6`; it does not invoke
this frontend entrypoint for that profile.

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

## Local run (host Node)

1. Install Node 24.22.1+ and `npm ci` (downloads Chromium via Playwright).
2. Copy `env.sh.template` → `env.sh`, fill the credentials for the account
   types selected by the profile.
3. Run the desired profile:
   ```sh
   PROFILE=browser-load ./entrypoint.sh
   ```

Use `PROFILE=lighthouse` or `PROFILE=all` when appropriate. The aggregated
`results/index.html` opens in the browser when `CI=false`.

## Local run (Docker)

```sh
docker build -t waste-obligations-lighthouse scenarios/frontend/
docker run --rm \
  -e ENVIRONMENT=perf-test \
  -e PROFILE=browser-load \
  -e CI=false \
  -e EPR_USER_EMAIL=... \
  -e EPR_USER_PASSWORD=... \
  -v "$(pwd)/scenarios/frontend/results:/opt/perftest-lighthouse/results" \
  waste-obligations-lighthouse
```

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
organisation included in the Lighthouse profile, for the hardcoded obligation
year (2026). The browser load test instead cancels declarations for each
generated organisation after its virtual user's browser context closes. It mirrors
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
`LOAD_TEST_USER_ITERATIONS` defaults to `1`. Raising it repeats the complete
journey sequentially for each virtual user without increasing browser
concurrency. Each repetition uses a fresh browser context seeded from the
captured authenticated state, but keeps the same allocation and correlation
header. After every successful non-final iteration, its declaration is
cancelled so the next iteration can start; final cleanup also cancels any
remaining declaration. A user stops after its first failed repetition; any
failed browser step makes the profile fail.

`LOAD_TEST_USER_START_JITTER_MS` defaults to `0`, so the existing immediate
start is preserved. Set it to a maximum delay in milliseconds (for example,
`30000`) to give each virtual user a random delay before its first journey.
The chosen delay is logged and included in the raw results; it is not included
in any journey-step timing.

After every virtual user completes its requested repetitions, the runner
cancels declarations for that allocated organisation before the allocation is
replaced by the next run. More iterations therefore lengthen both the journey
run and the final cleanup phase.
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
| `prn-obligations-browser-load` | `tests/prn-obligations-load-test.js`: concurrent virtual users run every journey |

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
the 2025 compliance record. Each block of ten user iterations follows this
split in user and iteration order, independent of jitter. Short runs may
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
once. No two journeys change the same note. One load-test iteration uses four
notes per user; the run stops before starting if an organisation has too few.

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

`LOAD_TEST_PRN_USER_COUNT` (default 40) virtual users run at once. Each signs
in once with its own session (the selection on the list is kept in the
session) and runs every journey `LOAD_TEST_PRN_USER_ITERATIONS` times (default
1). These are separate from the CSoC `LOAD_TEST_USER_COUNT` and
`LOAD_TEST_USER_ITERATIONS`, which are sized for a paced run with far more
users than these accounts have notes. The run needs iterations × 4 notes
awaiting acceptance per organisation (users × iterations × 4 per account on
LOCAL) and stops before signing in when an organisation has fewer. `LOAD_TEST_CSO_PERCENTAGE` and
`LOAD_TEST_USER_START_JITTER_MS` work as for CSoC. The run fails on any failed
step, or when a step's P95 exceeds its limit: `LOAD_TEST_PRN_STEP_P95_MS` for a
page (default 3000) and `LOAD_TEST_PRN_DOWNLOAD_P95_MS` for a file
download, today the PRN and PERN CSV (default 10000, the team's download NFR).

### Comparing browser load runs

`LOAD_TEST_BROWSER_CONTEXT_MODE=journey` (default) starts a fresh browser context
and page from the user's signed-in state for each journey. Use
`LOAD_TEST_BROWSER_CONTEXT_MODE=user` to keep one page and context per user
across journeys and iterations. This preserves cookies and warms the browser
cache. A failed journey discards that context. Each user still gets a separate
session and runs the same steps, including CSV downloads.

Compare runs with the same context mode, user mix, data and runner resources.
The HTML and JSON reports include the CPU and memory limits visible to the
runner and the number of CPU quota periods throttled during the journey loop,
including start jitter. These are cgroup v2 counters. Missing or unlimited
values appear as unknown. A throttled period indicates that the runner hit its
CPU quota at least once in that period. It does not measure time lost.

Step P95 covers the action through to page readiness. TTFB P95 uses the
final successful navigation request only. It excludes earlier redirects,
clicks and rendering. Downloads have no navigation TTFB. Compare these
percentiles separately and check proxy logs before attributing delays to a
service. The two percentiles can come from different samples.

Results: `results/prn-obligations-lighthouse/` (per-step `report.html`, an
`index.html` of scores and `results.json`) and `results/prn-obligations-load/`
(`index.html` with P50, P95, P99 and max per account and step, and
`load-test-results.json` with every timing).

## Performance floor

`PERFORMANCE_FLOOR` (default `0.5`) is the minimum Lighthouse `performance`
category score (0-1 range) for the run to exit zero. Any step below the
floor causes a non-zero exit code so CDP Portal surfaces the regression.

## Pipeline

The existing `.github/workflows/publish.yml` builds the root Dockerfile. Use
the CDP Portal `PROFILE` field to select `k6`, `lighthouse`, `browser-load`,
or `all` at run time. The standalone frontend Dockerfile remains useful for
local or separately deployed browser-only execution.
