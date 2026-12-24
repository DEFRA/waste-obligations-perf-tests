# waste-obligations-perf-tests

Performance test runner for the CDP Platform. One image, one entrypoint, with
three independently selectable workloads:

- **Backend** — K6 API load tests under [`scenarios/backend/`](./scenarios/backend/).
- **Lighthouse** — Direct Producer and Compliance Scheme Officer browser
  performance audits.
- **Browser load** — Direct Producer and Compliance Scheme Officer journeys,
  backed by deterministic Azure-stub organisation allocations.

The root `entrypoint.sh` runs the selected workload and emits a unified
`results/index.html` linking to each phase's aggregated report:

```
results/
├── index.html          ← unified landing page
├── backend/
│   ├── index.html      ← K6 summary table
│   └── <scenario>/     ← per-scenario summary.html + JUnit XML
├── backend-logs/       ← per-scenario k6 stdout/stderr
└── frontend/
    ├── index.html      ← Lighthouse and/or browser-load summary
    └── <step>/         ← per-step report.html + report.json, when selected
```

- [Licence](#licence)
  - [About the licence](#about-the-licence)

## Build

The Docker image is built automatically by
[.github/workflows/publish.yml](.github/workflows/publish.yml) on every push to
`main`. The resulting image is run on the CDP Platform; credentials and
runtime env vars are injected by the portal.

## Run

The performance tests are designed to be run from the CDP Portal. The CDP
Platform runs them like any other service — it takes the Docker image and
runs it as an ECS task. Set the Portal **Profile** field to select the
workload; the value is injected as `PROFILE`.

| `PROFILE` | Runs |
| --- | --- |
| `group` | Run selected profiles together with separate reports |
| `all` (default) | K6, Lighthouse, then browser load |
| `k6` | K6 only |
| `lighthouse` | Direct Producer and Compliance Scheme Officer Lighthouse audits |
| `browser-load` | Stub-initialised browser load test only |
| `unsubmitted` | Shared 500 organisation polling data and K6 reads, without browser login |
| `unsubmitted-journey` | The same polling reads concurrently with reusable submit/cancel journeys for expected organisations |
| `settings` | Export the listed portal settings to `results/settings.json` without running a workload |
| `prn-obligations` | Accept & Reject PRNs and Manage Obligations: Lighthouse, then browser load ([details](./scenarios/frontend/README.md#accept--reject-prns-and-manage-obligations)) |
| `prn-obligations-lighthouse` | Those pages' Lighthouse audits only |
| `prn-obligations-browser-load` | Those pages' browser load test only |
| `prn-obligations-production-mix` | Standalone 15-minute read-heavy sample |
| `obligation-calculation` | A first obligation calculation run on waste-obligations, then runs on changed packaging data, against the simulated packaging API ([details](#obligation-calculation-profile)) |

Unknown profile values fail before any test work starts. `ENVIRONMENT` remains
independent: it chooses the default target hosts, while `PROFILE` chooses the
workload. `TEST_SCENARIO` still selects a specific K6 script when the selected
profile includes K6.

### Set a repeatable load

The browser tests schedule journey starts against elapsed time. A fast response
leaves a slot free until its next turn. A slow journey can overlap the next one.
The pool limits simultaneous work. It does not set throughput.

| Workload | Default work | Change it with |
| --- | --- | --- |
| PRN browser | 5 full iterations/min for 15 minutes, one CSV each | `LOAD_TEST_PRN_RATE_PER_MINUTE`, `LOAD_TEST_PRN_USER_COUNT` |
| CSoC browser | 40 submit/cancel journeys/min for 15 minutes | `LOAD_TEST_RATE_PER_MINUTE`, `LOAD_TEST_USER_COUNT` |
| k6 | Fixed baseline or arrival rates in the selected script | `TEST_SCENARIO` |
| Unsubmitted | Polling and optional concurrent browser work on one catalogue | `LOAD_TEST_POLL_RATE_PER_MINUTE`, `LOAD_TEST_JOURNEY_RATE_PER_MINUTE` |
| Lighthouse | One audit per selected page and device | Select the audit profile |

The PRN rate is a provisional starting point pending live traffic measurements.
At five starts per minute the default schedules 75 iterations. The previous
40-user, ten-iteration run scheduled 400 and could finish faster as services
improved. Choose a different rate to repeat the same test at another load.
A start means a whole iteration, so HTTP volume still depends on the journey.

For a single browser rate set `LOAD_TEST_DURATION_MS` (default 900000).
For separate stages, use starts per minute followed by seconds. For example,
the following run schedules 3, 9 and 25 PRN iterations in successive stages.

```sh
export PROFILE=prn-obligations-browser-load
export LOAD_TEST_STAGES=1@180,3@180,5@300
./entrypoint.sh
```

Each stage starts immediately, then spaces starts evenly. A partial final
interval counts as one start. Use whole minutes to avoid rounding. The two
browser profiles default to 40 slots each and 1–3 seconds of random reading
time between actions. Set `LOAD_TEST_THINK_MIN_MS` and `LOAD_TEST_THINK_MAX_MS`
to adjust this range. These waits occupy a slot and stay outside step timers.
The former iteration and start jitter settings no longer drive either test.

Check the stage report before comparing latency. Missed starts fail a run.
A slot may be busy, or the runner may be over half an interval late. Neither
causes a retry burst. Peak simultaneous journeys includes work from earlier
stages. Timing rows and outcomes belong to the stage that started the work.
Allow time for the final journeys to finish. A few samples cannot establish
a reliable p95. Compare like stages across repeat runs.

Each scheduled browser stage records an `activity` entry per started journey
in its results and arrival plan. The UTC millisecond timestamps `startMs` and
`endMs` cover the occupied slot, including pauses, first-use sign-in and
cleanup. `passed` records the journey outcome. Missed starts have no entry.
`requestMs` lists request start times for frontend producer and scheme
documents, fetches, XHRs and journey CSV downloads. Redirects count separately.
Include preparatory page visits within a scheduled journey, such as opening
a note before rejection or paging through results, even if a later step fails.
This matches the route scope of the frontend traffic analysis. Sign-in,
static assets, data seeding, cleanup calls and standalone exports are excluded. The entries contain no URLs or account identifiers.
A request can fail after it starts. These counts measure browser demand,
not server responses or internal service calls.

### Opt in to Azure PRN latency

Leave `LOAD_TEST_PRN_LATENCY` unset for the undelayed baseline. Set it to
`lower` or `higher` to replay one of two observed 60-page PRN search
sequences in the Azure stub. The recorded delays add about 4.9 or 12.3
seconds across 60 pages. Both modes add 7 ms per detail read and 64 ms
per status request. Page-size-100 searches during setup also incur delay.
Other page sizes, calculations and sign-in are unchanged.

Deploy the supporting Azure stub first. The PRN browser workload requests
the mode during session allocation, including in `group` and the standalone
production mix. Setup fails if the stub does not confirm the request.
LOCAL uses a real PRN database and cannot simulate these delays.
Standalone CSoC runs do not request latency. Check the PRN HTML report
and `meta.prnLatency` in the raw timings for the confirmed mode.

Keep the stages, user pools and thresholds unchanged when comparing runs.
The higher trace alone exceeds the default 10-second large download limit.
Check missed starts as well as step timings. Remove the setting to return
to the undelayed baseline.

### Run profiles together

```sh
export PROFILE=group
export LOAD_TEST_PROFILES=browser-load,prn-obligations-browser-load,k6
export TEST_SCENARIO=get-obligations/scenario-a-load.js
export LOAD_TEST_STAGES=5@60,10@60
export LOAD_TEST_PRN_STAGES=1@60,5@60
./entrypoint.sh
```

This schedules 15 CSoC and six PRN starts. The PRN override takes precedence
over the shared browser stages. Without stage lists each browser uses its
own fixed rate. The browser clocks start together after preparation. k6 and
Lighthouse launch at release and keep their own durations and reporting.

PRN signs in on each slot’s first scheduled turn. This spreads sign-ins
across the run. The group waits for the browser and PRN data to be ready.
An invalid password fails a scheduled turn after other members have started.
Their setup time can affect actual overlap. The group waits for all members,
links their reports under `results/group/` and fails if any member fails.
Audit scores under load should be compared with the same mix of workloads.

Choose at least two workloads. The five members are `k6`, `lighthouse`,
`browser-load`, `prn-obligations-lighthouse` and `prn-obligations-browser-load`.
Within a group, `all` expands to the first three and `prn-obligations` to
the last two. Duplicate members after expansion fail before acquiring a lease.
The standalone composite profiles still run sequentially. In either mode,
`all` audits only account types present in the CSoC mix. Explicit `lighthouse`
audits both roles. Missing credentials stop the group before release.
Capacity readings include all workloads sharing the runner during the
measurement window. They cannot isolate CPU or memory used by one member.

The group uses one existing `all` lease with separate stub allocations for
each browser pool. On LOCAL, PRN audits and load share mutable notes, so
run that pair sequentially. The unsubmitted profiles own a growing catalogue
and a separate deadline. Use `unsubmitted-journey` for concurrent API,
polling and browser work. Neither polling profile can join a second group.
Settings exports and nested groups are also excluded.

### Four-user comparison

Set `PROFILE=prn-obligations-browser-load`, `LOAD_TEST_PRN_USER_COUNT=4`,
`LOAD_TEST_CSO_PERCENTAGE=75` and `LOAD_TEST_PRN_STAGES=4@600`.
This schedules 40 starts over ten minutes, one per slot each minute.
Compare with the former four users running ten iterations each. Check for
missed starts first. At the default five starts per minute each slot has
48 seconds before its next turn, including sign-in on its first turn.
Session checks run separately after the schedule drains.

### Read-heavy production sample

Select `PROFILE=prn-obligations-production-mix` in CDP with the same four slots
and 75% CSO share. This standalone profile always schedules one start per
minute for 15 minutes, regardless of the full comparison's stage settings.
It runs the same four isolated export checks before the first scheduled start.

Nine starts visit obligations. Six browse PRNs, including two visits through
page six, four filtered visits, both ascending sorts and Previous links.
One visit downloads the year CSV. Another submits a December note's year
when offered and stops before acceptance. No notes are accepted or rejected.
Use the full comparison to exercise those writes.

For the first run, count frontend responses from the first stage's
`scheduledAt` for 900 seconds. Exclude setup and post-run session checks.
Compare the total with the observed peak of 103 responses in 15 minutes.
Compare the route split separately with the seven-day sample of 56% obligations,
43% PRNs and 1% CSVs. Redirects and sign-ins affect those counts. Treat this as
a calibration run. A single scheduled CSV cannot establish a percentile trend.

### Comparing runs

With the Defra VPN connected, use the repository's Node version to compare
two completed CDP runs. Supply the **new run first**, then the baseline.
Copy the URLs from the suite's run pages or the top-level perf-test reports.

The first time you use URL mode, install the frontend dependencies and
Chromium before running the comparison.

```sh
(cd scenarios/frontend && npm ci && npx playwright install chromium)
```

Run the comparison from the repository root.

```sh
node lib/browser-report.mjs "$CURRENT_RUN_URL" "$BASELINE_RUN_URL"
```

Sign in to CDP in the Chromium window opened by the command. The CLI waits
up to five minutes for sign-in, then downloads one report at a time because
CDP grants access per run. It closes the temporary browser when finished.
You do not need to copy cookies or provide a password to the CLI. Each
invocation starts a fresh session. Offline comparisons of saved summaries
do not need a browser, a VPN or sign-in.

Use `--change` to highlight the difference between deployments above the
run table. The text comes from the person generating the report. It has no
effect on timing calculations or checks for matching test settings.

```sh
node lib/browser-report.mjs "$CURRENT_RUN_URL" "$BASELINE_RUN_URL" \
  --change "Frontend capacity doubled from 0.5 vCPU and 1 GB to 1 vCPU and 2 GB per instance."
```

The command prints the absolute path to `browser-report.html`. The default
directory is `reports/<current-id>-vs-<baseline-id>/`. An optional third
argument sets the output directory. Repeating a comparison replaces its
output files. The CLI processes raw timings in memory and saves only the
HTML, `browser-summary.json` (current) and `baseline-summary.json`. Keep
these generated files out of Git. No test is started or reconfigured.

The failure notices use only the two runs’ downloaded results. Each notice
identifies failed timing checks, missed starts and failed journeys by stage.
Where available, the first failed action per stage includes the account type,
step and browser timeout. Raw errors and service logs are excluded. Older
saved summaries may lack these details. A slow pre-load CSV benchmark is
separate from the staged workload result.

Expand **Download traces** below the pre-load CSV timings to find a request
by run, account, year, note count and elapsed time. Failed journey traces
appear in the failure notice. **View logs** opens perf-test OpenSearch in a
new tab. It searches across services and requires log access. If sign-in
loses the search, expand **Trace ID** and copy the ID into Discover.
Missing or invalid IDs produce no links. CDP may attach an ID only to an upstream
request. The CLI does not need OpenSearch access.

The standalone HTML compares two runs offline. The Previous and New
links open the original CDP runs when the run IDs are available. It contains no scripts, file
controls or embedded JSON. It shows completed tasks, scheduled starts per
minute, accounts used and waiting times at the busiest stage. The report
adds starts across workloads only when their rates, task counts and durations
match and their recorded start times are within one millisecond. Starts per minute describe demand, not concurrent users.

**Throughput and concurrency** uses recorded browser activity from each
workload. It counts frontend requests when they start and successful journeys
when they finish. Average active journeys equals occupied slot time divided by
period length. Peak active journeys counts slots occupied at the same instant
across workloads, including pauses and cleanup. These figures describe the
load generated by the test. They cannot establish maximum service capacity.

The report reads the stage count, duration and rates from each run. When
workloads change stage at different times, it splits the timeline at every
change. Work carries into later periods, but the final drain is excluded.
Runs with different schedules or account pools appear separately. Older
results without activity still show their original timing and demand data.

For each stage, the report takes the nearest-rank 95th percentile of the
successful observations in each activity. It pools recycling note page
actions separately from downloads. For a declaration it adds the page
times in each successful journey, excluding pauses. These summaries do
not replace the test's per-account and per-action checks. Each fixed file
download is a single observation before load.

Expand **Timings and sample counts by stage** to see all actions in test
order, grouped by stage and account type. The change is the new 95th
percentile minus the previous one in milliseconds. Positive values mean
longer waits. When sample counts or targets differ, the previous value
appears below the new one. A browser action can involve several requests.
Earlier summaries may lack the underlying measurements
needed for combined timings or the account split.

Use the same scheduled browser profile, group members, year, account pools,
stage schedule, browser context and pauses. Differences suppress timing
deltas. Changes in Azure latency are shown so you can compare latency modes.
Check service deployments separately. Earlier runs without stages and
runs that failed preparation cannot be compared.

#### Performance changes

The HTML report compares each workload at its first stage with the highest
scheduled start rate. It shows activity P95s and ranks up to five slower and
five faster actions by absolute change in milliseconds. Expand either ranking
and select an action to jump to its workload and stage in the detailed timings.
Use **P95 change by stage** to compare all stages. Ties use workload,
account type, journey and step. TTFB change is the difference between the
two time-to-first-byte P95s. It does not establish the cause of a slowdown.

| Assessment | Minimum absolute change | Minimum percentage change |
| --- | ---: | ---: |
| Major regression or improvement | 100 ms | 25% |
| Regression or improvement | 50 ms | 10% |

Both limits must be met before rounding. Positive changes are slower.
Smaller changes are stable. Percentages use the previous timing as the
denominator. A missing timing or zero baseline gives no percentage.
Assessments require at least 20 samples on both sides. The stage table
shows smaller samples for context and excludes them from consistency checks.
A consistent change meets the thresholds in the same direction across all
comparable stages, with at least two such stages.

Assessments require matching test settings, simulated delay and runner
limits, and two passing runs with all scheduled journeys completed.
The pre-load CSV percentages describe individual observations and do not
enter the rankings. These rules never change test results. The CLI uses
only the two summaries and produces the same assessment offline.

To reproduce a comparison without network access, pass saved summaries
or results directories in the local argument order below. Supply the same
`--change` text to reproduce the highlight. It belongs to the comparison,
so neither run summary stores it. Omit the option to leave the panel out.

```sh
node lib/browser-report.mjs current.json reports/comparison baseline.json
```

#### Individual result downloads

Open the run's main HTML report and use the download links above the results.

| Download | File under `results/` | Measurement window |
| --- | --- | --- |
| Runner stats for the whole profile | `runner-capacity.json` | Setup and all phases through report preparation |
| PRN journey stats and timings | `frontend/prn-obligations-load/load-test-results.json` | `meta.capacity` covers schedule release through journey completion, including first-turn sign-ins and excluding final session checks. `summary` and `rows` also include the separate session checks. |

For grouped PRN runs the second link points to `group/prn-obligations-browser-load/prn-obligations-load/load-test-results.json`. The same relative paths apply
in the CDP results upload. A configured CI upload failure fails the run.
If a local file link opens JSON in a tab, use Save link as. Settings
retains its settings-only upload.

Compare `cpuLimit` (vCPU) with `averageVcpu` (CPU seconds per elapsed
second). `throttled / periods` is the fraction of CPU quota periods in which
the runner hit its limit. `throttledUsec` is the kernel's accumulated
throttling counter delta. Neither measures service latency. Memory values
are bytes. `memoryStartBytes` and `memoryEndBytes` bracket the window.
`cgroupPeakBytes` covers the cgroup's lifetime and can include setup.
`oomKills` counts out-of-memory kills during the window.

The runner uses Linux cgroup membership and mount information to locate
v1 or v2 counters. If a CPU or memory limit is missing or unlimited, it
checks the ECS task metadata endpoint (v4 or v3) after sampling. A limit
labelled **ECS task** covers the whole task, including any sidecars.
CPU use and throttling still come from the runner's cgroup. Missing
readings appear as unknown in HTML and null in JSON. Check `sources` for
each measurement, `unavailable` for missing values and `diagnostics` for
file read failures at the start and end of the run.

For repeated browser journeys, `LOAD_TEST_BROWSER_CONTEXT_MODE=user`
keeps one context per virtual user. The default `journey` starts fresh each
time. Compare like with like because cookies and cached assets can survive
between journeys. This affects PRN journeys and repeated CSoC iterations.
Combined polling journeys still start fresh.
Lighthouse still runs isolated audits. Polling, k6 and settings have no
browser context to reuse. A one-journey allocation gains nothing from reuse.

The `settings` profile writes environment values as strings and unset values as
`null`. It includes credentials in clear text and uploads the file to the CDP
results location when configured. Use an appropriately restricted results
location. It does not resolve code defaults or acquire a lease.

Every workload profile requires `EPR_AZURE_STUB_BASE_URL`. Before any workload starts,
the runner acquires an exclusive run lease from the stub and renews it at most
once per minute. A second run against the same stub receives `409 Conflict`;
the lease is released on normal or failed completion and otherwise expires
after `EPR_LOAD_TEST_LEASE_DURATION_SECONDS` (600 seconds by default). This
keeps K6, Lighthouse and browser-load from overlapping against the same target
data. Restrict the stub's `/admin/load-test-runs` and `/admin/load-test-sessions`
routes to the performance-test runner at ingress.

## Local Running

### Obligation calculation profile

`PROFILE=obligation-calculation` starts a series of obligation calculation runs on waste-obligations, one after another,
and records a fixed window around each: by default a first run on the year's first data, then two runs on changed data,
20 minutes apart. The packaging API and Azure are simulated by epr-azure-stub
([its README](https://github.com/DEFRA/epr-azure-stub#packaging-data-for-the-obligation-calculation)): by default a
packaging year of 500 submitters, headroom over production's 428, each response delayed by the next of the seven production response times, and Azure
figures that match. So the windows measure waste-obligations only. It runs alone, never in `group`.

The session:

1. Checks that every window, the reads after them and a five-minute reserve fit the CDP task's two hours.
2. Before the first run only, resets the stub, so the session starts from the first production time and the year's
   first data: every submitter is created (turn it off with `OBLIGATION_CALCULATION_RESET_STUB=false`). The stub
   generates the same submitters for a year on every reset, and waste-obligations keeps the calculations it has saved,
   so the session then deletes the year's saved calculations: it reads every submitter calculated for the year from the
   calculation audit events and calls `DELETE /obligation-calculations?submitterOrganisationId=&obligationYear=` for
   each. That endpoint is non-production only: the `PerformanceTests` client must have `DeleteObligationCalculation`
   in its allowed endpoints (cdp-app-config, perf-test), otherwise each call returns 404 and the first-run check
   fails. It records no audit event. The reset
   also sets the year's size (`OBLIGATION_CALCULATION_DIRECT_REGISTRANTS`, 500 submitters by default), and the
   session stops if the stub didn't apply it. Each later run gets the stub's next call: the next production time, a share of
   submitters with changed figures and a few new ones (the stub's `Packaging__ChangedSubmittersPercent` and
   `Packaging__NewSubmittersPerCall`).
3. For each run: reads the stub's data summary and the audit event counter, then starts the run with
   `POST /admin/obligation-calculations?obligationYear=` (the `PerformanceTests` client has the admin scope). It
   stops if the year already has a pending or running run that it didn't queue, for example the previous run still
   going, and says so if calculation processing is off.
4. Waits the window (`OBLIGATION_CALCULATION_WINDOW_MINUTES`), then reads the run's calculation audit events (those
   after the counter that carry the run's correlation ID) and the stub's summary again, and starts the next run.
5. Stops at the first run that can't be started or read; the runs after it are not attempted.

waste-obligations has no read of a run's status, so the profile can't tell exactly when a run ended. A run passes when
it read the packaging data, and every created or updated calculation was sent to the analytics queue with none failed
or dead-lettered; the first run after a reset must have created a calculation for every submitter in the stub's
summary, and a run after the first must have updated some submitters. Unchanged submitters have no event. A
FAIL on the analytics queue check usually means the window was too short. The session passes when every planned run
passed. `results/obligation-calculation/`
holds `index.html` (a row per run, then each run's detail), `session.json` and `junit.xml` (each check per run): the
builds under test, and per run whether the stub was reset and how many saved calculations were deleted before it, the queued time
and the window's end, the packaging calls, the calculation events and when they were recorded and sent (the last is a
lower bound for the run's end), and the packaging data's size and delay. For the window, read in Grafana: `ObligationCalculationInstructionOutcome` (the run's end and
outcome), `ObligationCalculationSubmitterOutcome` (submitters by outcome),
`ObligationCalculationPackagingFetchDuration`, and memory, CPU, MongoDB and queue figures. The run's correlation ID
finds its logs.

| Lever | Default and effect |
| --- | --- |
| `OBLIGATION_CALCULATION_YEAR` | The current calendar year. The run reads the year before's packaging data |
| `OBLIGATION_CALCULATION_RUNS` | 3. Runs in the session: the first, then the runs on changed data (1 to 10) |
| `OBLIGATION_CALCULATION_WINDOW_MINUTES` | 20. Each run's window: from starting a run to starting the next. waste-obligations compares each calculation with Azure after the run, 10 messages every 15 seconds per instance (at least 12.5 minutes for 500 submitters), against the stub's current data; the window lets that finish before the next run changes the data. This profile doesn't measure the comparison |
| `OBLIGATION_CALCULATION_RESET_STUB` | `true`: the first run starts from the year's first data. `false` keeps the stub's call count, so the first run also gets changes |
| `OBLIGATION_CALCULATION_DIRECT_REGISTRANTS` | `483`: the reset makes the stub generate this many direct registrants, which with its 17 compliance schemes gives 500 submitters. `production`: the stub's configured, production-sized year (411 direct registrants, 428 submitters). A number needs the reset; without a reset the stub keeps the size it has |
| `OBLIGATION_CALCULATION_BUILDS` | Unset. The versions under test, shown in the report, for example `waste-obligations 1.2.3, epr-azure-stub 4.5.6` |

The stub's own settings (`Packaging__LatencyMs`, `Packaging__ChangedSubmittersPercent`,
`Packaging__NewSubmittersPerCall`) are in its cdp-app-config. waste-obligations needs calculation processing on, with
its packaging API pointed at the stub.

### Unsubmitted polling profiles

`PROFILE=unsubmitted` reads the public unsubmitted view without browser login.
`PROFILE=unsubmitted-journey` runs those reads alongside reusable submit/cancel browser cycles.
Both use the root entrypoint and its exclusive stub lease/heartbeat.

`unsubmitted-journey` also runs a dedicated endpoint performance workload. After
the stub has seeded the initial catalogue, it runs a baseline (1 VU, 1 iteration,
all checks must pass), then repeats Scenario A (10 requests/minute for 3 minutes)
and Scenario B (40 requests/minute for 5 minutes). This starts before service
readiness and browser authentication, so the first rounds observe initial
hydration and later rounds overlap submit/cancel journeys. It finishes the
current A/B round after the existing workloads end. A new round is not started
unless both phases, graceful stops, runner overhead and the five-minute cleanup
reserve fit inside the task budget. Spike and capacity remain separately
selectable backend scripts; they are not added to these SLA rounds.
If the budget prevents another round while the existing workloads are still
active, the session fails with incomplete API coverage rather than reporting
the earlier rounds as a passing full session.

Each A/B iteration issues **one** `GET /compliance-declarations/unsubmitted`,
rotating through pages of 100 for the initial pool and extending to later pages
as the observed total grows. Pages can be empty during hydration or submissions.
Checks validate HTTP 200, the paged response and target-year row structure,
allowing pending obligation metrics. Latency is gated by p95, not a per-response
two-second check. Each phase independently requires p95 below 2000 ms, failures
below 1%, checks above 99%, no dropped arrivals and at least the scheduled request
count (30 for A, 200 for B). A failed baseline prevents API load; a failed A/B
phase is retained and fails the session while later rounds continue collecting
evidence. Existing polling and browser outcome gates remain in force.

The 10/40 requests/minute are **dedicated API traffic**. Existing K6 polling,
readiness scans, browser discovery and journey membership verification generate
additional unsubmitted requests. The rates are not a cap on total endpoint
traffic, and other service activity can add further load.

Before API measurement starts, logs print an allowlisted effective configuration,
also saved as `results/run-configuration.json`. It records deployed discovery,
hydration, staleness and downstream pacing settings from the admin configuration
endpoint; seeded DP/CSO counts and source change periods; actual test windows,
arrival rates, concurrency and limits; task/authentication/readiness budgets;
and target hostnames. It records only credential-presence flags and omits tokens,
API keys, passwords, email addresses, URL userinfo, paths and query strings.
It does not dump CDP secrets or the process environment. Settings the service's
configuration endpoint does not expose are not inferred from runner variables.

Open `results/index.html` for the session, including the endpoint performance
card. Per-phase reports are saved under:

```text
results/get-unsubmitted-organisations/
├── index.html
├── session.json
├── baseline/summary.{html,json}
├── round-001/scenario-a-load/summary.{html,json}
├── round-001/scenario-b-stress/summary.{html,json}
└── round-002/...
```

Each phase also saves JUnit XML and a k6 log. The endpoint index shows phase
timestamps, the shared browser/polling start when available, later-page request
counts, observed total min/max and SLA metrics. Totals describe responses observed
during the phase; they do not prove all seeded obligations have hydrated.

For a local wiring check only, `LOAD_TEST_ALLOW_SHORT_SMOKE=true` permits
`LOAD_TEST_API_SCENARIO_A_DURATION=30s` and
`LOAD_TEST_API_SCENARIO_B_DURATION=30s`, alongside a shortened
`LOAD_TEST_POLL_DURATION`. These retain the 10/40 arrival rates but label results
SMOKE; remove the API duration overrides and smoke flag for the CDP release run.
The baseline and SLA scripts also respect `LOAD_TEST_OBLIGATION_YEAR`; within
the journey session they use the current year selected during initialisation.

The runner first reads the deployed service's admin-authorised
`GET /admin/unsubmitted-compliance-declarations/polling-configuration`. It rejects
missing endpoints, disabled pollers, malformed timings and explicit expectations
that disagree with the service. Runner variables do not configure the service.

| Lever | Owner / variable | Default and effect |
| --- | --- | --- |
| Organisation discovery | Service `OrganisationEligibility__RefreshPollIntervalSeconds` | 300 seconds in perf-test; production defaults to 1800 seconds with the poller disabled |
| Obligation refresh target | Service `OrganisationObligationHydration__RefreshInterval` | `00:30:00` |
| Summary staleness threshold | Service `OrganisationObligationHydration__MaximumSummaryStaleness` | `01:00:00`; observational logs/metrics, not a promise that every visible row is younger |
| Downstream request cap | Service `OrganisationObligationHydration__MaxDownstreamRequestsPerMinute` | 180 in perf-test; the service default is 20 |
| Hydration worker wake-up | Service `OrganisationObligationHydration__PollIntervalSeconds` | 60 seconds; batch/concurrency and pacing can add latency |
| Service expectations | Runner `LOAD_TEST_STALENESS_SECONDS`, `LOAD_TEST_EXPECTED_ORGANISATION_POLL_INTERVAL_SECONDS`, `LOAD_TEST_EXPECTED_OBLIGATION_REFRESH_INTERVAL_SECONDS` | Unset: use actual runtime values. Set: fail on mismatch |
| Measured windows | Runner `LOAD_TEST_POLL_CYCLES` | 2 times the largest discovery, refresh or pool/capacity window, and at least one staleness window; normally 60 minutes |
| Explicit measured duration | Runner `LOAD_TEST_POLL_DURATION` | Optional `ms`, `s`, `m` or `h` value, at most 24 hours; shorter than the required windows needs `LOAD_TEST_ALLOW_SHORT_SMOKE=true` |
| Readiness budget | Runner `LOAD_TEST_READINESS_TIMEOUT_MS` | Derived discovery + two schedule windows + capacity/wake-up headroom; about 69 minutes for 500 at perf-test defaults; positive explicit timeouts may be shorter, at most 24 hours |
| Task budget | Runner `LOAD_TEST_TASK_BUDGET_SECONDS` | 7200 seconds, bounded by the CDP two-hour limit; lower values are allowed. Clock starts at runner entrypoint; five-minute cleanup/report reserve is best effort |
| Authentication timeout | Runner `LOAD_TEST_AUTH_TIMEOUT_SECONDS` | 900 seconds for combined runs; reserved before readiness and enforced by the authentication barrier |
| Initial organisation pool | Runner `LOAD_TEST_USER_COUNT`, `LOAD_TEST_CSO_PERCENTAGE` | 500 total, 75% schemes: 125 producers and 375 schemes; 750 is also supported |
| Allocation bound | Stub `LoadTest__MaxOrganisationCount` | 100000, configurable 1–1000000; initial pool plus maximum growth must fit |
| Source organisation growth | Runner initialisation `LOAD_TEST_ORGANISATION_GROWTH_INTERVAL_SECONDS` | 1800 seconds; one extra ID per elapsed interval from initialisation |
| Source PRN change period | Runner initialisation `LOAD_TEST_OBLIGATION_CHANGE_INTERVAL_SECONDS` | 1800 seconds independently per organisation/year from first PRN read |
| Growth cap / years | Runner `LOAD_TEST_MAX_ADDITIONAL_ORGANISATIONS`, `LOAD_TEST_REGISTRATION_YEARS` | 288 additional IDs; years 2025–2030, each within 2023–2050 |
| Target year | Runner `LOAD_TEST_OBLIGATION_YEAR` | Actual service current year; historical years need an existing backfill |
| Public read rate | Runner `LOAD_TEST_POLL_RATE_PER_MINUTE` | 60 iterations/minute, configurable 1–6000; name searches can issue additional paged requests |
| Journey cycle arrivals | Runner `LOAD_TEST_JOURNEY_RATE_PER_MINUTE` | 1/minute, independently configurable above 0 and at most 600 |
| Journey concurrency | Runner `LOAD_TEST_JOURNEY_CONCURRENCY` | 4; saturation records missed slots and fails the run |
| Optional journey cap | Runner `LOAD_TEST_JOURNEY_LIMIT` | Unlimited cycles during the window by default; legacy `LOAD_TEST_BROWSER_SAMPLE_COUNT` is an explicit cap alias |

The downstream request cap is a ceiling. Warm-up pacing adapts to active and due
work relative to the refresh interval, with headroom; it can remain below 180 requests
per minute. Pool size divided by the cap is a lower bound, not a readiness promise.

Set the profile and values in the root `env.sh`. Default perf-test cadence:

```sh
export PROFILE=unsubmitted-journey
export LOAD_TEST_USER_COUNT=500
export LOAD_TEST_JOURNEY_RATE_PER_MINUTE=1
export LOAD_TEST_POLL_CYCLES=2
./entrypoint.sh
```

Use `LOAD_TEST_USER_COUNT=750` for the larger pool with the same timings.
Five-minute discovery is specific to perf-test; production retains its 30-minute
discovery interval and disabled poller. To increase obligation polling traffic further,
keep discovery at 300 seconds and deploy obligation refresh at `00:05:00`, keeping
staleness at `01:00:00`.
Set the matching optional expectation variables to 300, 300 and 3600. The runner
still measures 60 minutes because it still needs to cover the staleness threshold.
For an explicitly shorter local smoke run, set `LOAD_TEST_POLL_DURATION=1m` and
`LOAD_TEST_ALLOW_SHORT_SMOKE=true`; this does not prove two production windows.
The old `LOAD_TEST_CHANGE_INTERVAL_SECONDS` is deprecated and supplies both
source periods only when their new independent variables are absent.

Polling-only readiness checks every original ID, reference and calculated target-year
metric through public pages of at most 100. Combined readiness ends when at least
one exact ID of each configured account type from this run's original catalogue appears for the target year;
metrics and references do not gate browser startup. Stale IDs and later source-growth
IDs never receive browser journeys. The catalogue records the initial sightings. CDP stops performance tasks after two hours.
The runner measures its budget from entrypoint start, after container startup; it
has no CDP task-start timestamp. Its watchdog and five-minute cleanup reserve are
best effort: time before the entrypoint, scheduling delays and slow cleanup or
report uploads can consume the margin before the platform cutoff.
Readiness is capped by the remaining runner
time budget after reserving the full measured window, five minutes for cleanup and
reports, and the authentication timeout (15 minutes by default) for combined runs.
At defaults this leaves at most 55 minutes for polling-only readiness or 40 minutes
for combined readiness, less time already spent acquiring the lease and setting up.
The runner checks the budget again after authentication and fails if the complete
measured window cannot fit; it never shortens that window automatically. A watchdog
stops setup or workloads when only the five-minute cleanup reserve remains, including
journeys still draining after the measured window. Deadline termination fails the run.

The readiness sweep runs every five seconds and reads all pages, adding public API
traffic before measurement. This traffic is excluded from the K6 results. The
readiness budget is a timeout, not a forced wait. Warm-up ends as soon as those rows
are ready. Total runtime is warm-up, authentication,
the measured window and any in-flight journey drain. Flags and observation windows
alone do not establish metric age: worker slots, downstream pacing and retries can
add latency. Extremely short discovery/refresh intervals can increase generation
contention rather than shorten warm-up. PRN values change from their own first-read anchor, including numeric
changes across skipped phases; the next worker slot may observe a change later.

After readiness, the frontend checks that its session allocations match the original
catalogue, then authenticates once for each included DP/CSO user type. A startup
barrier starts K6 and browser arrivals at a shared timestamp. During measurement,
a public discovery scan runs every five seconds after the previous scan completes.
Positive sightings of original target-year IDs accumulate even when offset pages
shift during submissions. Absence from one scan never removes an eligible ID.
Later source-growth IDs can appear in read checks but have no original sessions
and never enter the browser pool. Real browser journeys request any missing
obligations through the normal application flow.

Every cycle submits, verifies saved Submitted status and absence from unsubmitted,
cancels, then verifies saved Cancelled status and presence. Each ID has at most one
cycle in flight through finalization. Only a completely successful cycle returns
the account to the end of the ready queue for fair reuse. Any failure quarantines
that ID for the rest of the run, even when recovery cancellation succeeds.
Combined journeys always cancel; obsolete `LOAD_TEST_ACCEPT_PERCENTAGE` is ignored.
`LOAD_TEST_JOURNEY_LIMIT` optionally caps total started cycles, independently of
pool size; `LOAD_TEST_BROWSER_SAMPLE_COUNT` remains an explicit legacy cap alias.
The default has no cycle cap. Legacy profiles retain their dispatch and cleanup.

Arrivals use `LOAD_TEST_JOURNEY_RATE_PER_MINUTE`, independently of K6's polling
rate. The scheduler keeps launch spacing and never catches up with a burst. Empty
ready queues keep waiting for discovery; consuming the first ready batch does not
end the measurement. Reports separate timing misses, concurrency saturation and
data starvation. Any missed slot, failed cycle, discovery failure or a run with no
cycles fails the combined run. These outcomes distinguish partial readiness from
insufficient concurrency. The measured window stays fixed, then owned in-flight
journeys drain within the existing task watchdog and lease lifecycle.

The root runner owns separate frontend and K6 process groups, tracks detached
browser descendants and stops/reaps those workloads before releasing the lease
on timeout or interruption. Cleanup failure stops the heartbeat and leaves the
lease to expire, instead of releasing it while a workload may still be active.

`results/polling-catalogue.json` saves actual runtime configuration, derived budgets,
year, source periods and the original catalogue. K6 saves a configuration JSON with
its HTML/JSON/JUnit reports under `results/backend/unsubmitted-polling/`. Browser
results record total cycles separately from unique organisations, discovered and
never-seen original IDs, quarantined IDs, remaining available accounts, effective
configuration and each category of missed slots. Discovery traffic is additional
to K6 traffic. Combined K6 checks allow null pending metric fields and omit full
pool count minima while submissions change membership; structural, reference,
year, type and filter checks remain. Polling-only keeps calculated initial metrics
and its full-pool checks. Run reports measure reads and journeys while discovery,
obligation hydration and source changes overlap; they do not establish metric age
or synchronization correctness without the runtime state/membership checks.

Release/expiry clears process-local stub allocations; the two seeded browser
organisations remain as a baseline. Persisted service snapshots can survive a run,
so readiness uses exact fresh-run IDs. Restrict all three stub administrative routes
at ingress and run one stub replica.

Deploy in order: Waste Obligations timing endpoint, stub, perf-test service config,
then runner. The new runner requires the endpoint and fails clearly during a rolling
backward deployment; it never grants itself admin access or changes live settings.
Run root helper tests with `node --test lib/*.test.mjs` and frontend HTTP checks with
`npm test` in `scenarios/frontend`.

### Using the Entrypoint Script

Copy `env.sh.template` to `env.sh`, set `EPR_AZURE_STUB_BASE_URL`, and fill in
the shared K6 basic-auth vars and credentials for the account types included in
the browser load-test mix.
In the `all` profile, Lighthouse audits each account type represented in that
mix. The explicit `lighthouse` profile audits both account types.

```bash
./entrypoint.sh
```

The default profile runs K6 first, then Lighthouse and browser load, then
writes the unified index and opens it in your browser when `CI=false`. Set
`PROFILE=browser-load` for only the browser load test, `PROFILE=lighthouse`
for Lighthouse only, or `PROFILE=k6` for K6 only.

You'll need [k6](https://k6.io/docs/get-started/installation/) and Node 24.22.1+
installed locally (`brew install k6 node` on macOS). The Lighthouse phase
installs its npm deps on first run. Alternatively, use Docker.

### Using Docker

```bash
# Configure compose/perf-tests.env from the template
cp compose/perf-tests.env.template compose/perf-tests.env

# Build and run
docker compose up --build
```

Results land in `./reports/` (volume-mounted from
`results/` in the container) and are viewable at http://localhost:8080.

## Scenarios

See [`scenarios/backend/README.md`](./scenarios/backend/README.md) for the
full K6 list and load models. With `TEST_SCENARIO=all`, every baseline is run
first as a gate, followed by the capacity, load, stress and spike scenarios;
the local-only soak test is excluded.

Authentication is HTTP Basic. `scenarios/backend/entrypoint.sh` base64-encodes
`$WASTE_OBLIGATION_USERNAME:$WASTE_OBLIGATION_PASSWORD` once at startup and
exports it as `AUTH_TOKEN`, which the scenarios send as
`Authorization: Basic ${__ENV.AUTH_TOKEN}`.

## Notification load by profile

Notification capture can be enabled for every root profile, but it only records requests produced during the run. `k6` and `unsubmitted` read data and do not themselves submit or cancel declarations. `lighthouse` audits producer and scheme browser journeys; `browser-load` runs browser submissions and cleanup, and `all` combines K6, Lighthouse and browser load. `unsubmitted-journey` runs polling alongside browser submission and cancellation cycles for both account types. Other activity or delayed messages can appear in the capture window.

For a short notification wiring check, use `PROFILE=unsubmitted-journey`, `LOAD_TEST_ALLOW_SHORT_SMOKE=true`, `LOAD_TEST_POLL_DURATION=1m`, `LOAD_TEST_API_SCENARIO_A_DURATION=30s`, `LOAD_TEST_API_SCENARIO_B_DURATION=30s`, `LOAD_TEST_JOURNEY_RATE_PER_MINUTE=5` and `NOTIFICATION_CAPTURE_ENABLED=true`. Leave the default 75% scheme mix, or set `LOAD_TEST_CSO_PERCENTAGE` to the desired mix. Readiness waits for each configured account type, and dispatch favours the configured ratio among organisations already discovered. Verify both types appear in the frontend results. Startup and hydration precede the measured minute, and the capture wait follows it. This smoke run is not a release performance measurement and does not prove queues drained or that every email was produced.

## Reporting

Set `NOTIFICATION_CAPTURE_ENABLED=true` to save accepted Notify requests to
`results/notifications/index.html` and `capture.json`, linked from the main report. The HTML report counts accepted requests by template ID.
The runner records the stub's starting cursor before workloads and snapshots later
requests for its `EPR_LOAD_TEST_RUN_ID` after a 30-second wait
(`NOTIFICATION_CAPTURE_WAIT_SECONDS`, 0–120). The stub captures only while that
run's lease is active and includes `runId` and `expiresAtUtc` on each record.
The runner keeps renewing its lease during this wait. Lease release stops new
capture but does not delete records: each expires independently, after 24 hours by
default (`NotifyCapture__RetentionSeconds` on the stub, 60–604800 seconds).
Requests accepted before the starting cursor or tagged with another run are
excluded. The ID records the active lease at acceptance, so delayed requests from
earlier runs or unrelated activity during the lease can still appear. This
observation window does not prove queues have drained or that every
submitted/cancelled declaration produced its expected emails.
Zero requests are shown explicitly without claiming a successful email journey.

Deploy the stub's `/govuk-notify` API and `/admin/notify/notifications` endpoint
before enabling capture. Restrict the inspection endpoint to the performance-test
runner at ingress; its response and the generated reports contain recipient names,
addresses and personalisation. Stub state is process-local and retains the latest
10,000 unexpired requests. A restart, missing endpoint, wrong run ID, expiry or
capacity overflow after the starting cursor fails capture; expiry and overflow
still save a report marked incomplete. Truncation is conservative across all runs.
Run one stub replica.

In perf-test, route the notification service's Account Backend, OAuth token and
Waste Organisations clients to the stub, but keep Waste Obligations pointed at
the real perf-test service with a read-only client credential. Route
`Notify__BaseAddress` to the stub's `/govuk-notify/` prefix and set
`NotificationCommandDelivery__EmailDeliveryCutoverUtc` before the test actions.
The stub accepts Notify requests and returns acceptance evidence without sending
email or rendering real templates. GOV.UK Notify credentials are unnecessary;
the SDK still requires a synthetic key in its expected two-UUID format.

Provision the paired Waste Obligations client secret and notification-service
password in CDP, alongside the service's evidence-digest and recipient-lane secrets.
Deploy the read-only ACL and stub first, then the notification config, then enable
capture on the runner. Other environments' send cutovers are independent.

The root entrypoint writes a unified `results/index.html` with Backend and
Frontend cards showing pass/fail status and step/scenario counts, plus the
notification capture link when enabled. Each
card links to that phase's own aggregated index. Per-phase outputs:

- **Backend (K6)**: per-scenario `summary.html`, `summary.json`, `junit.xml`
  under `results/backend/<scenario>/`; aggregated `results/backend/index.html`.
- **Frontend**: Lighthouse reports and/or browser-load timing results under
  `results/frontend/`; aggregated at `results/frontend/index.html`.

In CI mode (`CI=true` and `RESULTS_OUTPUT_S3_PATH` set), the root entrypoint
makes a single S3 upload of the whole `results/` tree.

## Licence

THIS INFORMATION IS LICENSED UNDER THE CONDITIONS OF THE OPEN GOVERNMENT LICENCE found at:

<http://www.nationalarchives.gov.uk/doc/open-government-licence/version/3>

The following attribution statement MUST be cited in your products and applications when using this information.

> Contains public sector information licensed under the Open Government licence v3

### About the licence

The Open Government Licence (OGL) was developed by the Controller of Her Majesty's Stationery Office (HMSO) to enable
information providers in the public sector to license the use and re-use of their information under a common open
licence.

It is designed to encourage use and re-use of information freely and flexibly, with only a few conditions.

### Fixed export comparison on each CDP PRN browser run

Deploy [Azure stub #93](https://github.com/DEFRA/epr-azure-stub/pull/93)
first. Every allocated PRN browser run reserves four additional organisations
of the CSO role (DP for producer-only runs). No extra credentials or global
stub settings are needed. These allocations are separate from scheduled users.
LOCAL uses a shared SQL database and cannot supply this comparison.

Before starting the schedule, the runner signs in separately for each size
and downloads the current compliance year's obligations CSV once in this order.

| Notes across years | Expected unique CSV rows | API pages at 100 notes per page before year filtering |
| ---: | ---: | ---: |
| 6,000 | 4,800 | 60 |
| 100 | 80 | 1 |
| 500 | 400 | 5 |
| 3,300 | 2,640 | 33 |

The input sizes stay fixed when the API changes its filters or page size.
Use the current compliance year. Compare the same account type and runner
size. The HTML report and `meta.exports` in the journey JSON show elapsed
milliseconds, bytes and validated rows. `export-comparison.json` is written
before scheduled load. A missing allocation, sign-in failure, missing CSV,
duplicate number, wrong year or incorrect row count fails the comparison.
A single sample above the download limit is marked SLOW. Scheduled step
P95 remains independent. Repeat runs before drawing conclusions about latency.

Measure scheduled traffic from the first stage release through drain. Exclude
the four comparison exports and their sign-ins when comparing with earlier
runs. To measure actual API pages, match each frontend CSV response to API
requests by trace ID in OpenSearch. Page counts in the table are historical
expectations, not measurements or pass criteria.
