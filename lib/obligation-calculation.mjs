import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertMeasurementFits } from './polling-budget.mjs'
import { apiHeaders, backendUrl } from './unsubmitted-polling.mjs'

// Starts one obligation calculation run on waste-obligations and records a fixed window around it. The packaging API
// and Azure are simulated by epr-azure-stub, so the window measures waste-obligations only. waste-obligations has no
// read of a run's status, so the run's end, its submitters by outcome and its fetch time are read from Grafana.

const minute = 60000
const escape = value => String(value ?? '—').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
const realSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

export function calculationConfig(env = process.env, now = new Date()) {
  const number = (key, fallback, min, max) => {
    const value = Number(env[key] ?? fallback)
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} must be an integer between ${min} and ${max}`)
    return value
  }
  if (!env.EPR_AZURE_STUB_BASE_URL) throw new Error('EPR_AZURE_STUB_BASE_URL is required to read the simulated packaging data')
  // A reset gives every run the same data and the first production delay, so runs compare.
  const resetStub = env.OBLIGATION_CALCULATION_RESET_STUB !== 'false'
  // A headroom run: the stub generates this many direct registrants (production: 411) from its reset on.
  const directRegistrants = env.OBLIGATION_CALCULATION_DIRECT_REGISTRANTS?.trim()
    ? number('OBLIGATION_CALCULATION_DIRECT_REGISTRANTS', null, 0, 100000)
    : null
  if (directRegistrants !== null && !resetStub) {
    throw new Error('OBLIGATION_CALCULATION_DIRECT_REGISTRANTS needs the stub reset: the stub takes sizes only on a reset (unset OBLIGATION_CALCULATION_RESET_STUB)')
  }
  return {
    year: number('OBLIGATION_CALCULATION_YEAR', now.getUTCFullYear(), 2025, 2030),
    windowMilliseconds: number('OBLIGATION_CALCULATION_WINDOW_MINUTES', 60, 1, 110) * minute,
    resetStub,
    directRegistrants,
    builds: env.OBLIGATION_CALCULATION_BUILDS?.trim() || null,
    stubUrl: env.EPR_AZURE_STUB_BASE_URL.replace(/\/$/, '')
  }
}

async function request(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(60000) })
  if (response.status === 404 && options.notFound !== undefined) return options.notFound
  if (response.status === 409 && options.conflict) throw new Error(options.conflict)
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${new URL(url).pathname} failed: ${response.status}`)
  return response.status === 204 ? null : response.json()
}

export async function readCalculationEvents(afterSequence, { fetcher, env, traceId = null }) {
  const events = []
  let after = afterSequence
  for (;;) {
    const query = new URLSearchParams({ entity: 'obligation_calculation', afterSequence: String(after), limit: '500' })
    // The admin endpoint streams newline-delimited JSON, one event a line.
    const response = await fetcher(`${backendUrl(env)}/admin/audit-events?${query}`, { headers: apiHeaders(env), signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`GET /admin/audit-events failed: ${response.status}`)
    const page = (await response.text()).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    // Only what the report needs: the events carry whole calculations.
    // Only this run's events (they carry its correlation ID), and only what the report needs.
    events.push(...page.filter(event => !traceId || event.traceId === traceId).map(({ sequence, eventType, occurredAt, recordedAt, dispatches }) =>
      ({ sequence, eventType, occurredAt, recordedAt,
        dispatches: Object.values(dispatches ?? {}).map(({ status, date }) => ({ status, date })) })))
    if (page.length < 500) return events
    after = page.at(-1).sequence
  }
}

const difference = (after, before, key) => after?.[key] != null && before?.[key] != null ? after[key] - before[key] : null

const dispatchesWith = (events, status) => events.flatMap(event => event.dispatches ?? []).filter(dispatch => dispatch.status === status)

export function observe({ datasetBefore, datasetAfter, events }) {
  const packagingCalls = difference(datasetAfter, datasetBefore, 'yearCalls')
  const comparisonResults = difference(datasetAfter, datasetBefore, 'comparisonResults')
  const recorded = events.map(event => event.recordedAt).filter(Boolean).sort()
  const created = events.filter(event => event.eventType === 'calculation.created').length
  const updated = events.filter(event => event.eventType === 'calculation.updated').length
  const withStatus = status => events.filter(event => (event.dispatches ?? []).some(dispatch => dispatch.status === status)).length
  const sent = withStatus('Dispatched')
  const dispatchDates = dispatchesWith(events, 'Dispatched').map(dispatch => dispatch.date).filter(Boolean).sort()
  const failed = withStatus('Failed')
  const deadLettered = withStatus('DeadLettered')
  const changed = created + updated
  const checks = [
    { name: 'The run was started', passed: true, detail: 'waste-obligations queued the run' },
    { name: 'The run read the packaging data', passed: packagingCalls != null && packagingCalls > 0,
      detail: packagingCalls == null ? 'The stub summary was not read' : `${packagingCalls} packaging call(s) to the stub during the window` },
    // Each created or updated calculation is sent to the analytics queue and compared with Azure, so these show the
    // run's work finished inside the window.
    { name: 'Every created or updated calculation was sent to the analytics queue', passed: sent === changed && failed === 0 && deadLettered === 0,
      detail: `${sent} sent, ${failed} failed and ${deadLettered} dead-lettered, of ${changed} created or updated` },
    { name: 'Every created or updated calculation was compared with Azure', passed: comparisonResults != null && comparisonResults >= changed,
      detail: comparisonResults == null ? 'The stub summary was not read' : `${comparisonResults} comparison result(s) for ${changed} created or updated` }
  ]
  return {
    passed: checks.every(check => check.passed),
    checks,
    packagingCalls,
    comparisonReads: difference(datasetAfter, datasetBefore, 'comparisonReads'),
    comparisonResults,
    events: {
      created,
      updated,
      dispatched: sent,
      failed,
      deadLettered,
      firstRecordedAt: recorded[0] ?? null,
      lastRecordedAt: recorded.at(-1) ?? null,
      firstDispatchedAt: dispatchDates[0] ?? null,
      lastDispatchedAt: dispatchDates.at(-1) ?? null
    }
  }
}

export function junit(session) {
  // An error after the run was queued doesn't mean it never started.
  const failure = session.instruction
    ? [{ name: 'The run was started', passed: true, detail: session.instruction.id }, { name: 'The window was recorded', passed: false, detail: session.error }]
    : [{ name: 'The run was started', passed: false, detail: session.error }]
  const cases = (session.result?.checks ?? failure)
    .map(check => `<testcase classname="obligation-calculation" name="${escape(check.name)}">${check.passed ? '' : `<failure message="${escape(check.detail)}"/>`}</testcase>`)
  const failures = cases.filter(item => item.includes('<failure')).length
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="obligation-calculation" tests="${cases.length}" failures="${failures}">${cases.join('')}</testsuite>\n`
}

export async function writeReport(directory, session) {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'session.json'), JSON.stringify(session, null, 2))
  await writeFile(path.join(directory, 'junit.xml'), junit(session))
  const assets = fileURLToPath(new URL('../scenarios/backend/lib/report/', import.meta.url))
  await copyFile(path.join(assets, 'report.css'), path.join(directory, 'report.css'))
  const result = session.result
  const instruction = session.instruction ?? {}
  const dataset = session.datasetAfter ?? session.datasetBefore ?? {}
  const verdict = session.finishedAt ? result?.passed ? 'PASS' : 'FAIL' : 'INCOMPLETE'
  const row = (label, value) => `<tr><th>${escape(label)}</th><td>${escape(value)}</td></tr>`
  const checks = (result?.checks ?? []).map(check =>
    `<tr class="${check.passed ? 'pass' : 'fail'}"><td>${escape(check.name)}</td><td class="status">${check.passed ? '✓ pass' : '✗ fail'}</td><td>${escape(check.detail)}</td></tr>`).join('')
  await writeFile(path.join(directory, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>Obligation calculation performance</title><link rel="stylesheet" href="report.css"></head><body>
    <h1>Obligation calculation performance</h1>
    <p class="meta">Obligation year ${escape(session.year)} · Run at ${escape(session.startedAt)} · ${verdict}</p>
    <p class="meta"><a href="../index.html">All performance results</a> · <a href="session.json">Run details (JSON)</a> · <a href="junit.xml">JUnit</a></p>
    ${session.error ? `<div class="panel"><p>${escape(session.error)}</p></div>` : ''}
    <h2>Checks</h2><div class="panel" style="padding:0"><table><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>${checks}</tbody></table></div>
    <h2>Window</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Builds under test', session.settings?.builds ?? 'Not recorded (set OBLIGATION_CALCULATION_BUILDS)')}${row('Stub reset before the run', session.settings?.resetStub ? 'Yes' : 'No')}
      ${row('Data size', session.settings?.directRegistrants == null ? 'Production (the stub\'s configured sizes)' : `${session.settings.directRegistrants} direct registrants (headroom)`)}
      ${row('Run', instruction.id)}${row('Correlation ID (search the logs with it)', instruction.correlationId)}
      ${row('Queued (UTC)', instruction.createdAt)}${row('Window ends (UTC)', session.windowEndsAt)}
      ${row('First calculation event recorded (UTC)', result?.events.firstRecordedAt)}
      ${row('Last calculation event recorded (UTC): the run ended at or after this', result?.events.lastRecordedAt)}
    </tbody></table></div>
    <h2>What the window saw</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Packaging calls to the stub', result?.packagingCalls)}
      ${row('Audit events: created / updated (unchanged submitters have none)', result ? `${result.events.created} / ${result.events.updated}` : '—')}
      ${row('Audit events sent to the analytics queue / failed / dead-lettered', result ? `${result.events.dispatched} / ${result.events.failed} / ${result.events.deadLettered}` : '—')}
      ${row('First and last sent to the analytics queue (UTC)', result ? `${result.events.firstDispatchedAt ?? '—'} to ${result.events.lastDispatchedAt ?? '—'}` : '—')}
      ${row('Azure comparisons: reads / results sent to the stub', result ? `${result.comparisonReads ?? '—'} / ${result.comparisonResults ?? '—'}` : '—')}
    </tbody></table></div>
    <h2>Simulated packaging data (epr-azure-stub)</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Packaging year', dataset.packagingYear)}${row('Submitters: direct registrants / compliance schemes', `${dataset.directRegistrants ?? '—'} / ${dataset.complianceSchemes ?? '—'}`)}
      ${row('Producers', dataset.producers)}${row('Materials', dataset.materials)}${row('Response size (bytes)', dataset.bytes)}
      ${row('Packaging calls so far: all years / this year', `${dataset.calls ?? '—'} / ${dataset.yearCalls ?? '—'}`)}${row('Packaging API delay for the last call (ms)', dataset.lastDelayMs)}
    </tbody></table></div>
    <h2>Read in Grafana for the window</h2><div class="panel"><p>waste-obligations has no read of a run's status. For the queued time to the window's end, read:
      <code>ObligationCalculationInstructionOutcome</code> (the run's end and its outcome), <code>ObligationCalculationSubmitterOutcome</code>
      (submitters created, updated, unchanged and failed), <code>ObligationCalculationPackagingFetchDuration</code>, and memory, CPU,
      MongoDB and queue figures.</p></div>
    </body></html>`)
}

export async function runCalculation(env = process.env, { fetcher = fetch, sleep = realSleep, now = Date.now } = {}) {
  const config = calculationConfig(env)
  const directory = env.OBLIGATION_CALCULATION_RESULTS_DIR
  if (!directory) throw new Error('OBLIGATION_CALCULATION_RESULTS_DIR is required')
  const startedAt = now()
  const session = { year: config.year, startedAt: new Date(startedAt).toISOString(), settings: { ...config, stubUrl: undefined } }
  try {
    // The window, the reads after it and the report must fit inside the CDP task's two hours.
    assertMeasurementFits({ measuredDurationMilliseconds: config.windowMilliseconds }, env, startedAt)
    const stubHeaders = { Accept: 'application/json' }
    if (config.resetStub) {
      // Without a size the reset goes back to the stub's configured (production) sizes.
      const sizes = config.directRegistrants === null ? {}
        : { headers: { ...stubHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ directRegistrants: config.directRegistrants }) }
      await request(fetcher, `${config.stubUrl}/admin/packaging/reset`, { method: 'POST', headers: stubHeaders, ...sizes })
    }
    session.datasetBefore = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
    // An older stub ignores the size in the reset, so check it was applied before starting the run.
    if (config.directRegistrants !== null && session.datasetBefore?.directRegistrants !== config.directRegistrants) {
      throw new Error(`The run asked for ${config.directRegistrants} direct registrants but the stub has ${session.datasetBefore?.directRegistrants ?? 'none'}: deploy an epr-azure-stub that takes sizes on its reset`)
    }
    // No counter yet means no audit events yet.
    const counter = await request(fetcher, `${backendUrl(env)}/admin/audit-events/counter`, { headers: apiHeaders(env), notFound: { sequence: 0 } })
    session.afterSequence = counter.sequence
    const created = await request(fetcher, `${backendUrl(env)}/admin/obligation-calculations?obligationYear=${config.year}`, { method: 'POST', headers: apiHeaders(env), conflict: 'Calculation processing is off in waste-obligations (ScheduledJobs__ObligationCalculation__Processing__Enabled)' })
    // The create returns a Pending or Running run for the year if there is one, so check the run is this one.
    const adopted = created.status !== 'Pending' || Date.parse(created.createdAt) < startedAt - 5000
    if (adopted) throw new Error(`A run for ${config.year} queued at ${created.createdAt} was already ${created.status}; wait for it to finish, then run again`)
    session.instruction = created
    await writeReport(directory, session)
    console.log(`Obligation calculation ${created.id} for ${config.year} queued at ${created.createdAt}; recording for ${config.windowMilliseconds / minute} minutes`)
    await sleep(config.windowMilliseconds)
    session.windowEndsAt = new Date(now()).toISOString()
    session.datasetAfter = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
    const events = await readCalculationEvents(session.afterSequence, { fetcher, env, traceId: created.correlationId })
    session.result = observe({ datasetBefore: session.datasetBefore, datasetAfter: session.datasetAfter, events })
  } catch (error) {
    session.error = error.message
  }
  session.finishedAt = new Date(now()).toISOString()
  await writeReport(directory, session)
  return session.result?.passed ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCalculation()
