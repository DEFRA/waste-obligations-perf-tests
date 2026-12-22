import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiHeaders, backendUrl } from './unsubmitted-polling.mjs'

// One obligation calculation run on waste-obligations, timed from the instruction it records. The packaging API
// and Azure are simulated by epr-azure-stub, so the run measures waste-obligations only.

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
    timeoutMilliseconds: number('OBLIGATION_CALCULATION_TIMEOUT_MINUTES', 60, 1, 110) * minute,
    drainMilliseconds: number('OBLIGATION_CALCULATION_DRAIN_MINUTES', 15, 0, 60) * minute,
    pollMilliseconds: number('OBLIGATION_CALCULATION_POLL_SECONDS', 10, 1, 300) * 1000,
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

export const isFinished = instruction => instruction?.status === 'Completed' || instruction?.status === 'Failed'

export async function waitForInstruction(id, { fetcher, env, timeoutMilliseconds, pollMilliseconds, sleep = realSleep, now = Date.now }) {
  const deadline = now() + timeoutMilliseconds
  for (;;) {
    const instruction = await request(fetcher, `${backendUrl(env)}/admin/obligation-calculations/${id}`, { headers: apiHeaders(env) })
    if (isFinished(instruction)) return { instruction, timedOut: false }
    if (now() + pollMilliseconds > deadline) return { instruction, timedOut: true }
    await sleep(pollMilliseconds)
  }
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

const seconds = (from, to) => from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 100) / 10 : null

export function evaluate({ instruction, timedOut, dataset, events }) {
  const counts = instruction?.submitters
  const calculated = counts ? counts.created + counts.updated + counts.unchanged : null
  const created = events.filter(event => event.eventType === 'calculation.created').length
  const updated = events.filter(event => event.eventType === 'calculation.updated').length
  const checks = [
    { name: 'The run completed', passed: !timedOut && instruction?.status === 'Completed' && instruction.failureCount === 0,
      detail: timedOut ? 'Timed out before the run finished' : `Status ${instruction?.status}, ${instruction?.failureCount} failed attempt(s)` },
    { name: 'Every submitter was calculated', passed: counts != null && counts.failed === 0 && calculated === dataset.submitters,
      detail: counts ? `${calculated} calculated and ${counts.failed} failed, of ${dataset.submitters} submitters in the packaging data` : 'No submitter counts recorded' },
    { name: 'An audit event for each created or updated submitter', passed: counts != null && created === counts.created && updated === counts.updated,
      detail: `${created} created and ${updated} updated events; the run recorded ${counts?.created ?? '—'} created and ${counts?.updated ?? '—'} updated` }
  ]
  return {
    passed: checks.every(check => check.passed),
    checks,
    timings: {
      queuedSeconds: seconds(instruction?.createdAt, instruction?.startedAt),
      runSeconds: seconds(instruction?.startedAt, instruction?.completedAt),
      totalSeconds: seconds(instruction?.createdAt, instruction?.completedAt)
    },
    events: { created, updated, dispatched: events.filter(event => event.dispatched).length,
      lastRecordedAt: events.map(event => event.recordedAt).sort().at(-1) ?? null }
  }
}

export function junit(session) {
  const cases = (session.result?.checks ?? [{ name: 'The run completed', passed: false, detail: session.error }])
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
  const counts = instruction.submitters ?? {}
  const dataset = session.datasetAfter ?? session.datasetBefore ?? {}
  const verdict = session.finishedAt ? result?.passed ? 'PASS' : 'FAIL' : 'INCOMPLETE'
  const row = (label, value) => `<tr><th>${escape(label)}</th><td>${escape(value)}</td></tr>`
  const checks = (result?.checks ?? []).map(check =>
    `<tr class="${check.passed ? 'pass' : 'fail'}"><td>${escape(check.name)}</td><td class="status">${check.passed ? '✓ pass' : '✗ fail'}</td><td>${escape(check.detail)}</td></tr>`).join('')
  const comparisons = session.datasetAfter && session.datasetBefore
    ? `${session.datasetAfter.comparisonReads - session.datasetBefore.comparisonReads} Azure reads and ${session.datasetAfter.comparisonResults - session.datasetBefore.comparisonResults} results sent to the stub`
    : '—'
  await writeFile(path.join(directory, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>Obligation calculation performance</title><link rel="stylesheet" href="report.css"></head><body>
    <h1>Obligation calculation performance</h1>
    <p class="meta">Obligation year ${escape(session.year)} · Run at ${escape(session.startedAt)} · ${verdict}</p>
    <p class="meta"><a href="../index.html">All performance results</a> · <a href="session.json">Run details (JSON)</a> · <a href="junit.xml">JUnit</a></p>
    ${session.error ? `<div class="panel"><p>${escape(session.error)}</p></div>` : ''}
    <h2>Checks</h2><div class="panel" style="padding:0"><table><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>${checks}</tbody></table></div>
    <h2>Timings</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Instruction', instruction.id)}${row('Correlation ID (search the logs with it)', instruction.correlationId)}
      ${row('Queued (UTC)', instruction.createdAt)}${row('Started (UTC)', instruction.startedAt)}${row('Completed (UTC)', instruction.completedAt)}
      ${row('Waiting to start (s)', result?.timings.queuedSeconds)}${row('Run (s): packaging read, then every submitter calculated and saved', result?.timings.runSeconds)}
      ${row('Last audit event recorded (UTC)', result?.events.lastRecordedAt)}${row('Measurement window ends (UTC), after the drain', session.windowEndsAt)}
    </tbody></table></div>
    <h2>Submitters and events</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Created', counts.created)}${row('Updated', counts.updated)}${row('Unchanged', counts.unchanged)}${row('Failed', counts.failed)}
      ${row('Audit events: created / updated', result ? `${result.events.created} / ${result.events.updated}` : '—')}
      ${row('Audit events sent to the analytics queue by the end of the window', result?.events.dispatched)}
      ${row('Azure comparisons during the window', comparisons)}
    </tbody></table></div>
    <h2>Simulated packaging data (epr-azure-stub)</h2><div class="panel" style="padding:0"><table><tbody>
      ${row('Packaging year', dataset.packagingYear)}${row('Submitters: direct registrants / compliance schemes', `${dataset.directRegistrants ?? '—'} / ${dataset.complianceSchemes ?? '—'}`)}
      ${row('Producers', dataset.producers)}${row('Materials', dataset.materials)}${row('Response size (bytes)', dataset.bytes)}
      ${row('Packaging API delay for this run (ms)', dataset.lastDelayMs)}${row('Packaging calls so far: all years / this year', `${dataset.calls ?? '—'} / ${dataset.yearCalls ?? '—'}`)}
    </tbody></table></div>
    <p class="footer">Memory, CPU, MongoDB and queue figures for the window are read from Grafana for waste-obligations.</p>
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
    if (created.status !== 'Pending') throw new Error(`An instruction for ${config.year} was already ${created.status}; wait for it to finish, then run again`)
    session.instruction = created
    await writeReport(directory, session)
    console.log(`Obligation calculation ${created.id} for ${config.year} queued at ${created.createdAt}`)
    const { instruction, timedOut } = await waitForInstruction(created.id, { fetcher, env, sleep, now, ...config })
    session.instruction = instruction
    console.log(`Obligation calculation ${instruction.id}: ${timedOut ? 'timed out' : instruction.status} at ${instruction.completedAt ?? new Date(now()).toISOString()}`)
    if (!timedOut && config.drainMilliseconds > 0) await sleep(config.drainMilliseconds)
    session.windowEndsAt = new Date(now()).toISOString()
    session.datasetAfter = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
    const events = await readCalculationEvents(session.afterSequence, { fetcher, env })
    session.result = evaluate({ instruction, timedOut, dataset: session.datasetAfter, events })
  } catch (error) {
    session.error = error.message
  }
  session.finishedAt = new Date(now()).toISOString()
  await writeReport(directory, session)
  return session.result?.passed ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCalculation()
