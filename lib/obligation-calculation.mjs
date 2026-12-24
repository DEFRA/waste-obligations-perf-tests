import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertMeasurementFits } from './polling-budget.mjs'
import { apiHeaders, backendUrl } from './unsubmitted-polling.mjs'

// Starts a series of obligation calculation runs on waste-obligations, one after another, and records a fixed window
// around each. The first follows a stub reset, so every submitter is new; each later run gets the stub's next call, with
// a share of submitters changed and a few added. The packaging API and Azure are simulated by epr-azure-stub, so the
// windows measure waste-obligations only. waste-obligations has no read of a run's status, so each run's end, its
// submitters by outcome and its fetch time are read from Grafana.

const minute = 60000
const defaultDirectRegistrants = 483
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
  // The stub generates this many direct registrants from its reset on. The default, 483, with the 17 compliance
  // schemes gives 500 submitters, headroom over production (411 direct registrants, 428 submitters). 'production'
  // keeps the stub's configured sizes. Without a reset the stub keeps whatever size it has.
  const sizeSetting = env.OBLIGATION_CALCULATION_DIRECT_REGISTRANTS?.trim()
  const directRegistrants = sizeSetting === 'production' ? null
    : sizeSetting ? number('OBLIGATION_CALCULATION_DIRECT_REGISTRANTS', null, 0, 100000)
      : resetStub ? defaultDirectRegistrants : null
  if (sizeSetting && sizeSetting !== 'production' && !resetStub) {
    throw new Error('OBLIGATION_CALCULATION_DIRECT_REGISTRANTS needs the stub reset: the stub takes sizes only on a reset (unset OBLIGATION_CALCULATION_RESET_STUB)')
  }
  return {
    year: number('OBLIGATION_CALCULATION_YEAR', now.getUTCFullYear(), 2025, 2030),
    runs: number('OBLIGATION_CALCULATION_RUNS', 3, 1, 10),
    // waste-obligations compares each calculation with Azure after the run, 10 messages every 15 seconds per instance
    // (at least 12.5 minutes for 500), against the stub's current data. The next run changes that data, so the window
    // leaves room for the comparison to finish before it starts.
    windowMilliseconds: number('OBLIGATION_CALCULATION_WINDOW_MINUTES', 20, 1, 110) * minute,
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

// A calculation's submitter ID as the audit event carries it: a standard UUID binary (subtype 04), or a string.
export function submitterId(value) {
  if (typeof value === 'string') return value
  if (typeof value?.$uuid === 'string') return value.$uuid
  if (value?.$binary?.subType !== '04') return null
  const hex = Buffer.from(value.$binary.base64, 'base64').toString('hex')
  return hex.length === 32 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null
}

// Every submitter waste-obligations has saved a calculation for in the year, from the calculation audit events.
export async function readCalculatedSubmitters(year, { fetcher, env }) {
  const submitters = new Set()
  let after = 0
  for (;;) {
    const query = new URLSearchParams({ entity: 'obligation_calculation', afterSequence: String(after), limit: '500' })
    const response = await fetcher(`${backendUrl(env)}/admin/audit-events?${query}`, { headers: apiHeaders(env), signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`GET /admin/audit-events failed: ${response.status}`)
    const page = (await response.text()).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    for (const { sequence, after: calculation } of page) {
      if (calculation?.obligationYear !== year) continue
      const id = submitterId(calculation.submitterOrganisationId)
      if (!id) throw new Error(`The calculation in audit event ${sequence} has no readable submitter ID`)
      submitters.add(id)
    }
    if (page.length < 500) return [...submitters]
    after = page.at(-1).sequence
  }
}

// Deletes the year's saved calculations, so the stub's reset data is new to waste-obligations and the first run creates
// every calculation. Uses the non-production DeleteObligationCalculation endpoint, which must be allowed for this
// client; it records no audit event. A 404 means already deleted (or the endpoint not allowed: the first-run check
// then fails).
export async function deleteCalculations(year, { fetcher, env }) {
  const submitters = await readCalculatedSubmitters(year, { fetcher, env })
  const outcome = { submitters: submitters.length, deleted: 0, notFound: 0 }
  for (let index = 0; index < submitters.length; index += 10) {
    await Promise.all(submitters.slice(index, index + 10).map(async id => {
      const query = new URLSearchParams({ submitterOrganisationId: id, obligationYear: String(year) })
      const response = await fetcher(`${backendUrl(env)}/obligation-calculations?${query}`, { method: 'DELETE', headers: apiHeaders(env), signal: AbortSignal.timeout(60000) })
      if (response.status === 204) outcome.deleted++
      else if (response.status === 404) outcome.notFound++
      else throw new Error(`DELETE /obligation-calculations failed: ${response.status}`)
    }))
  }
  return outcome
}

const difference = (after, before, key) => after?.[key] != null && before?.[key] != null ? after[key] - before[key] : null

const dispatchesWith = (events, status) => events.flatMap(event => event.dispatches ?? []).filter(dispatch => dispatch.status === status)

export function observe({ datasetBefore, datasetAfter, events, number = 1, firstCalculation = false }) {
  const packagingCalls = difference(datasetAfter, datasetBefore, 'yearCalls')
  const recorded = events.map(event => event.recordedAt).filter(Boolean).sort()
  const created = events.filter(event => event.eventType === 'calculation.created').length
  const updated = events.filter(event => event.eventType === 'calculation.updated').length
  const withStatus = status => events.filter(event => (event.dispatches ?? []).some(dispatch => dispatch.status === status)).length
  const sent = withStatus('Dispatched')
  const dispatchDates = dispatchesWith(events, 'Dispatched').map(dispatch => dispatch.date).filter(Boolean).sort()
  const failed = withStatus('Failed')
  const deadLettered = withStatus('DeadLettered')
  const changed = created + updated
  const submitters = datasetBefore?.submitters ?? null
  const checks = [
    { name: 'The run was started', passed: true, detail: 'waste-obligations queued the run' },
    { name: 'The run read the packaging data', passed: packagingCalls != null && packagingCalls > 0,
      detail: packagingCalls == null ? 'The stub summary was not read' : `${packagingCalls} packaging call(s) to the stub during the window` },
    // Each created or updated calculation is sent to the analytics queue, so this shows the run's work finished
    // inside the window.
    { name: 'Every created or updated calculation was sent to the analytics queue', passed: sent === changed && failed === 0 && deadLettered === 0,
      detail: `${sent} sent, ${failed} failed and ${deadLettered} dead-lettered, of ${changed} created or updated` },
    // A later run reads the stub's next call, which changes a share of submitters, so it should update some.
    // The stub generates the same IDs for a year on every reset, and waste-obligations keeps the calculations it has
    // saved, so a year calculated before gives no first calculations: the first run would update or skip them.
    ...firstCalculation ? [{ name: 'The first run created a calculation for every submitter', passed: submitters != null && created === submitters && updated === 0,
      detail: submitters == null ? 'The stub summary was not read'
        : `${created} created and ${updated} updated, of ${submitters} submitters. If the year's calculations were not deleted before the run, check DeleteObligationCalculation is allowed for this client in waste-obligations` }] : [],
    ...number > 1 ? [{ name: 'The run updated the changed submitters', passed: updated > 0, detail: `${updated} updated and ${created} created` }] : []
  ]
  return {
    passed: checks.every(check => check.passed),
    checks,
    packagingCalls,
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

const runChecks = run => {
  if (run.result) return run.result.checks
  // An error after the run was queued doesn't mean it never started.
  return run.instruction
    ? [{ name: 'The run was started', passed: true, detail: run.instruction.id }, { name: 'The window was recorded', passed: false, detail: run.error }]
    : [{ name: 'The run was started', passed: false, detail: run.error }]
}

export const sessionPassed = session => !session.error && (session.runs ?? []).length === session.settings?.runs &&
  session.runs.every(run => run.result?.passed && !run.error)

export function junit(session) {
  const runs = session.runs ?? []
  const checks = runs.length
    ? runs.flatMap(run => runChecks(run).map(check => ({ ...check, name: `Run ${run.number}: ${check.name}` })))
    : [{ name: 'The first run was started', passed: false, detail: session.error }]
  const cases = checks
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
  const runs = session.runs ?? []
  const verdict = session.finishedAt ? sessionPassed(session) ? 'PASS' : 'FAIL' : 'INCOMPLETE'
  const row = (label, value) => `<tr><th>${escape(label)}</th><td>${escape(value)}</td></tr>`
  const table = rows => `<div class="panel" style="padding:0"><table><tbody>${rows}</tbody></table></div>`
  const summary = runs.map(run => `<tr class="${run.result?.passed ? 'pass' : 'fail'}"><td>${run.number}</td><td>${run.resetStub ? 'Reset: first data' : 'Next call: changes'}</td>
    <td>${escape(run.instruction?.createdAt)}</td><td>${escape(run.result ? `${run.result.events.created} / ${run.result.events.updated}` : null)}</td>
    <td>${escape(run.result?.events.lastRecordedAt)}</td><td>${escape(run.result?.events.lastDispatchedAt)}</td><td>${escape(run.datasetAfter?.lastDelayMs)}</td>
    <td class="status">${run.result ? run.result.passed ? '✓ pass' : '✗ fail' : '✗ incomplete'}</td></tr>`).join('')
  const detail = run => {
    const result = run.result
    const instruction = run.instruction ?? {}
    const dataset = run.datasetAfter ?? run.datasetBefore ?? {}
    const checks = runChecks(run).map(check =>
      `<tr class="${check.passed ? 'pass' : 'fail'}"><td>${escape(check.name)}</td><td class="status">${check.passed ? '✓ pass' : '✗ fail'}</td><td>${escape(check.detail)}</td></tr>`).join('')
    return `<h2>Run ${run.number}</h2>
    <div class="panel" style="padding:0"><table><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>${checks}</tbody></table></div>
    <h3>Window</h3>${table(`
      ${row('Stub reset before the run', run.resetStub ? 'Yes' : 'No: the stub\'s next call, with changes')}
      ${run.deletedCalculations ? row('Saved calculations deleted before the run', `${run.deletedCalculations.deleted} deleted, ${run.deletedCalculations.notFound} already gone, of ${run.deletedCalculations.submitters} submitters calculated for the year before`) : ''}
      ${row('Run', instruction.id)}${row('Correlation ID (search the logs with it)', instruction.correlationId)}
      ${row('Queued (UTC)', instruction.createdAt)}${row('Window ends (UTC)', run.windowEndsAt)}
      ${row('First calculation event recorded (UTC)', result?.events.firstRecordedAt)}
      ${row('Last calculation event recorded (UTC): the run ended at or after this', result?.events.lastRecordedAt)}`)}
    <h3>What the window saw</h3>${table(`
      ${row('Packaging calls to the stub', result?.packagingCalls)}
      ${row('Audit events: created / updated (unchanged submitters have none)', result ? `${result.events.created} / ${result.events.updated}` : '—')}
      ${row('Audit events sent to the analytics queue / failed / dead-lettered', result ? `${result.events.dispatched} / ${result.events.failed} / ${result.events.deadLettered}` : '—')}
      ${row('First and last sent to the analytics queue (UTC)', result ? `${result.events.firstDispatchedAt ?? '—'} to ${result.events.lastDispatchedAt ?? '—'}` : '—')}`)}
    <h3>Simulated packaging data (epr-azure-stub)</h3>${table(`
      ${row('Packaging year', dataset.packagingYear)}${row('Submitters: direct registrants / compliance schemes', `${dataset.directRegistrants ?? '—'} / ${dataset.complianceSchemes ?? '—'}`)}
      ${row('Producers', dataset.producers)}${row('Materials', dataset.materials)}${row('Response size (bytes)', dataset.bytes)}
      ${row('Packaging calls so far: all years / this year', `${dataset.calls ?? '—'} / ${dataset.yearCalls ?? '—'}`)}${row('Packaging API delay for the last call (ms)', dataset.lastDelayMs)}`)}`
  }
  await writeFile(path.join(directory, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>Obligation calculation performance</title><link rel="stylesheet" href="report.css"></head><body>
    <h1>Obligation calculation performance</h1>
    <p class="meta">Obligation year ${escape(session.year)} · Started at ${escape(session.startedAt)} · ${runs.length} of ${escape(session.settings?.runs)} run(s) · ${verdict}</p>
    <p class="meta"><a href="../index.html">All performance results</a> · <a href="session.json">Run details (JSON)</a> · <a href="junit.xml">JUnit</a></p>
    ${session.error ? `<div class="panel"><p>${escape(session.error)}</p></div>` : ''}
    <h2>Settings</h2>${table(`
      ${row('Builds under test', session.settings?.builds ?? 'Not recorded (set OBLIGATION_CALCULATION_BUILDS)')}
      ${row('Data size', session.settings?.directRegistrants == null ? 'Production (the stub\'s configured sizes)' : `${session.settings.directRegistrants} direct registrants and the stub's compliance schemes`)}
      ${row('Runs, one after another', session.settings?.runs)}${row('Window per run (minutes): from queuing a run to queuing the next', session.settings ? session.settings.windowMilliseconds / minute : null)}`)}
    <h2>Runs</h2><div class="panel" style="padding:0"><table><thead><tr><th>Run</th><th>Packaging data</th><th>Queued (UTC)</th><th>Created / updated</th>
      <th>Last event recorded (UTC)</th><th>Last sent to the analytics queue (UTC)</th><th>Packaging delay (ms)</th><th>Status</th></tr></thead><tbody>${summary}</tbody></table></div>
    ${runs.map(detail).join('')}
    <h2>Read in Grafana for each window</h2><div class="panel"><p>waste-obligations has no read of a run's status. For each run's queued time to its window's end, read:
      <code>ObligationCalculationInstructionOutcome</code> (the run's end and its outcome), <code>ObligationCalculationSubmitterOutcome</code>
      (submitters created, updated, unchanged and failed), <code>ObligationCalculationPackagingFetchDuration</code>, and memory, CPU,
      MongoDB and queue figures.</p></div>
    </body></html>`)
}

async function calculate(run, config, env, { fetcher, sleep, now, save }) {
  const stubHeaders = { Accept: 'application/json' }
  const queuedFrom = now()
  if (run.resetStub) {
    // Without a size the reset goes back to the stub's configured (production) sizes.
    const sizes = config.directRegistrants === null ? {}
      : { headers: { ...stubHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ directRegistrants: config.directRegistrants }) }
    await request(fetcher, `${config.stubUrl}/admin/packaging/reset`, { method: 'POST', headers: stubHeaders, ...sizes })
  }
  run.datasetBefore = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
  // An older stub ignores the size in the reset, so check it was applied before starting the run.
  if (run.resetStub && config.directRegistrants !== null && run.datasetBefore?.directRegistrants !== config.directRegistrants) {
    throw new Error(`The run asked for ${config.directRegistrants} direct registrants but the stub has ${run.datasetBefore?.directRegistrants ?? 'none'}: deploy an epr-azure-stub that takes sizes on its reset`)
  }
  if (run.resetStub) {
    run.deletedCalculations = await deleteCalculations(config.year, { fetcher, env })
    console.log(`Deleted ${run.deletedCalculations.deleted} saved calculation(s) for ${config.year} before run ${run.number} (${run.deletedCalculations.notFound} already gone)`)
  }
  // No counter yet means no audit events yet.
  const counter = await request(fetcher, `${backendUrl(env)}/admin/audit-events/counter`, { headers: apiHeaders(env), notFound: { sequence: 0 } })
  run.afterSequence = counter.sequence
  const created = await request(fetcher, `${backendUrl(env)}/admin/obligation-calculations?obligationYear=${config.year}`, { method: 'POST', headers: apiHeaders(env), conflict: 'Calculation processing is off in waste-obligations (ScheduledJobs__ObligationCalculation__Processing__Enabled)' })
  // The create returns a Pending or Running run for the year if there is one, so check the run is this one.
  const adopted = created.status !== 'Pending' || Date.parse(created.createdAt) < queuedFrom - 5000
  if (adopted) throw new Error(`A run for ${config.year} queued at ${created.createdAt} was already ${created.status}; wait for it to finish, then run again`)
  run.instruction = created
  await save()
  console.log(`Obligation calculation run ${run.number} (${created.id}) for ${config.year} queued at ${created.createdAt}; recording for ${config.windowMilliseconds / minute} minutes`)
  await sleep(config.windowMilliseconds)
  run.windowEndsAt = new Date(now()).toISOString()
  run.datasetAfter = await request(fetcher, `${config.stubUrl}/admin/packaging/${config.year - 1}`, { headers: stubHeaders })
  const events = await readCalculationEvents(run.afterSequence, { fetcher, env, traceId: created.correlationId })
  run.result = observe({ datasetBefore: run.datasetBefore, datasetAfter: run.datasetAfter, events, number: run.number, firstCalculation: run.resetStub })
}

export async function runCalculation(env = process.env, { fetcher = fetch, sleep = realSleep, now = Date.now } = {}) {
  const config = calculationConfig(env)
  const directory = env.OBLIGATION_CALCULATION_RESULTS_DIR
  if (!directory) throw new Error('OBLIGATION_CALCULATION_RESULTS_DIR is required')
  const startedAt = now()
  const session = { year: config.year, startedAt: new Date(startedAt).toISOString(), settings: { ...config, stubUrl: undefined }, runs: [] }
  const save = () => writeReport(directory, session)
  try {
    // Every window, the reads after them and the report must fit inside the CDP task's two hours.
    assertMeasurementFits({ measuredDurationMilliseconds: config.runs * config.windowMilliseconds }, env, startedAt)
    for (let number = 1; number <= config.runs; number++) {
      // Only the first run resets the stub; each later run gets its next call, with changes.
      const run = { number, resetStub: number === 1 && config.resetStub }
      session.runs.push(run)
      try {
        await calculate(run, config, env, { fetcher, sleep, now, save })
      } catch (error) {
        run.error = error.message
        break
      }
      await save()
    }
  } catch (error) {
    session.error = error.message
  }
  session.finishedAt = new Date(now()).toISOString()
  await save()
  return sessionPassed(session) ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runCalculation()
