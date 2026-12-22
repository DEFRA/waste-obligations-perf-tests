import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
  return {
    year: number('OBLIGATION_CALCULATION_YEAR', now.getUTCFullYear(), 2025, 2030),
    windowMilliseconds: number('OBLIGATION_CALCULATION_WINDOW_MINUTES', 60, 1, 110) * minute,
    resetStub: env.OBLIGATION_CALCULATION_RESET_STUB === 'true',
    stubUrl: env.EPR_AZURE_STUB_BASE_URL.replace(/\/$/, '')
  }
}

async function request(fetcher, url, options = {}) {
  const response = await fetcher(url, { ...options, signal: AbortSignal.timeout(60000) })
  if (response.status === 404 && options.notFound !== undefined) return options.notFound
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${new URL(url).pathname} failed: ${response.status}`)
  return response.status === 204 ? null : response.json()
}

export async function readCalculationEvents(afterSequence, { fetcher, env }) {
  const events = []
  let after = afterSequence
  for (;;) {
    const query = new URLSearchParams({ entity: 'obligation_calculation', afterSequence: String(after), limit: '500' })
    // The admin endpoint streams newline-delimited JSON, one event a line.
    const response = await fetcher(`${backendUrl(env)}/admin/audit-events?${query}`, { headers: apiHeaders(env), signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`GET /admin/audit-events failed: ${response.status}`)
    const page = (await response.text()).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    // Only what the report needs: the events carry whole calculations.
    events.push(...page.map(({ sequence, eventType, occurredAt, recordedAt, dispatches }) =>
      ({ sequence, eventType, occurredAt, recordedAt, dispatched: Object.keys(dispatches ?? {}).length > 0 })))
    if (page.length < 500) return events
    after = page.at(-1).sequence
  }
}

const difference = (after, before, key) => after?.[key] != null && before?.[key] != null ? after[key] - before[key] : null

export function observe({ datasetBefore, datasetAfter, events }) {
  const packagingCalls = difference(datasetAfter, datasetBefore, 'yearCalls')
  const recorded = events.map(event => event.recordedAt).filter(Boolean).sort()
  const checks = [
    { name: 'The run was started', passed: true, detail: 'waste-obligations queued the run' },
    { name: 'The run read the packaging data', passed: packagingCalls != null && packagingCalls > 0,
      detail: packagingCalls == null ? 'The stub summary was not read' : `${packagingCalls} packaging call(s) to the stub during the window` }
  ]
  return {
    passed: checks.every(check => check.passed),
    checks,
    packagingCalls,
    comparisonReads: difference(datasetAfter, datasetBefore, 'comparisonReads'),
    comparisonResults: difference(datasetAfter, datasetBefore, 'comparisonResults'),
    events: {
      created: events.filter(event => event.eventType === 'calculation.created').length,
      updated: events.filter(event => event.eventType === 'calculation.updated').length,
      dispatched: events.filter(event => event.dispatched).length,
      firstRecordedAt: recorded[0] ?? null,
      lastRecordedAt: recorded.at(-1) ?? null
    }
  }
}

export function junit(session) {
  const cases = (session.result?.checks ?? [{ name: 'The run was started', passed: false, detail: session.error }])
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
      ${row('Run', instruction.id)}${row('Correlation ID (search the logs with it)', instruction.correlationId)}
      ${row('Queued (UTC)', instruction.createdAt)}${row('Window ends (UTC)', session.windowEndsAt)}
      ${row('First calculation event recorded (UTC)', result?.events.firstRecordedAt)}
      ${row('Last calculation event recorded (UTC): the run ended at or after this', result?.events.lastRecordedAt)}
    </tbody></table></div>
    <h2>What the window saw</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Packaging calls to the stub', result?.packagingCalls)}${row('Packaging API delay for the last call (ms)', dataset.lastDelayMs)}
      ${row('Audit events: created / updated (unchanged submitters have none)', result ? `${result.events.created} / ${result.events.updated}` : '—')}
      ${row('Audit events sent to the analytics queue', result?.events.dispatched)}
      ${row('Azure comparisons: reads / results sent to the stub', result ? `${result.comparisonReads ?? '—'} / ${result.comparisonResults ?? '—'}` : '—')}
    </tbody></table></div>
    <h2>Simulated packaging data (epr-azure-stub)</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Packaging year', dataset.packagingYear)}${row('Submitters: direct registrants / compliance schemes', `${dataset.directRegistrants ?? '—'} / ${dataset.complianceSchemes ?? '—'}`)}
      ${row('Producers', dataset.producers)}${row('Materials', dataset.materials)}${row('Response size (bytes)', dataset.bytes)}
      ${row('Packaging calls so far: all years / this year', `${dataset.calls ?? '—'} / ${dataset.yearCalls ?? '—'}`)}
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
  const session = { year: config.year, startedAt: new Date(now()).toISOString(), settings: { ...config, stubUrl: undefined } }
  try {
    const stubHeaders = { Accept: 'application/json' }
    if (config.resetStub) await request(fetcher, `${config.stubUrl}/admin/packaging/reset`, { method: 'POST', headers: stubHeaders })
    session.datasetBefore = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
    // No counter yet means no audit events yet.
    const counter = await request(fetcher, `${backendUrl(env)}/admin/audit-events/counter`, { headers: apiHeaders(env), notFound: { sequence: 0 } })
    session.afterSequence = counter.sequence
    const created = await request(fetcher, `${backendUrl(env)}/admin/obligation-calculations?obligationYear=${config.year}`, { method: 'POST', headers: apiHeaders(env) })
    if (created.status !== 'Pending') throw new Error(`A run for ${config.year} was already ${created.status}; wait for it to finish, then run again`)
    session.instruction = created
    await writeReport(directory, session)
    console.log(`Obligation calculation ${created.id} for ${config.year} queued at ${created.createdAt}; recording for ${config.windowMilliseconds / minute} minutes`)
    await sleep(config.windowMilliseconds)
    session.windowEndsAt = new Date(now()).toISOString()
    session.datasetAfter = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
    const events = await readCalculationEvents(session.afterSequence, { fetcher, env })
    session.result = observe({ datasetBefore: session.datasetBefore, datasetAfter: session.datasetAfter, events })
  } catch (error) {
    session.error = error.message
  }
  session.finishedAt = new Date(now()).toISOString()
  await writeReport(directory, session)
  return session.result?.passed ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCalculation()
