import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { calculationConfig, deleteCalculations, junit, observe, readCalculatedSubmitters, readCalculationEvents, runCalculation, sessionPassed, submitterId } from './obligation-calculation.mjs'

const env = { EPR_AZURE_STUB_BASE_URL: 'http://stub/', EPR_BACKEND_BASE_URL: 'http://backend', AUTH_TOKEN: 'token' }
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
const ndjson = items => ({ ok: true, status: 200, text: async () => items.map(item => JSON.stringify(item) + '\n').join('') })

test('configuration defaults to the current obligation year and three runs 20 minutes apart', () => {
  const config = calculationConfig(env, new Date('2026-12-22T09:00:00Z'))
  assert.equal(config.year, 2026)
  assert.equal(config.runs, 3)
  assert.equal(config.windowMilliseconds, 1200000)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_RUNS: '1' }).runs, 1)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_RUNS: '0' }), /OBLIGATION_CALCULATION_RUNS/)
  assert.equal(config.stubUrl, 'http://stub')
  assert.equal(config.resetStub, true)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_RESET_STUB: 'false' }).resetStub, false)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '90' }).windowMilliseconds, 5400000)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2027' }).year, 2027)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2040' }), /OBLIGATION_CALCULATION_YEAR/)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '0' }), /OBLIGATION_CALCULATION_WINDOW_MINUTES/)
  assert.throws(() => calculationConfig({}), /EPR_AZURE_STUB_BASE_URL/)
})

test('the stub is reset to 500 submitters unless production size is asked for', () => {
  assert.equal(calculationConfig(env).directRegistrants, 483)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: '600' }).directRegistrants, 600)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: 'production' }).directRegistrants, null)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_RESET_STUB: 'false' }).directRegistrants, null, 'no reset keeps the stub\'s size')
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_RESET_STUB: 'false', OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: 'production' }).directRegistrants, null)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: '-1' }), /OBLIGATION_CALCULATION_DIRECT_REGISTRANTS/)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: '483', OBLIGATION_CALCULATION_RESET_STUB: 'false' }),
    /OBLIGATION_CALCULATION_DIRECT_REGISTRANTS needs the stub reset/)
})

test('calculation events are paged after the starting sequence and kept small', async () => {
  const pages = [
    Array.from({ length: 500 }, (_, i) => ({ sequence: 11 + i, eventType: 'calculation.created', traceId: 'run', after: { big: true },
      dispatches: { calculation: { status: 'Dispatched', date: '2026-12-22T09:01:00Z', attemptCount: 1 } } })),
    [{ sequence: 511, eventType: 'calculation.updated', traceId: 'run', dispatches: {} }, { sequence: 512, eventType: 'calculation.updated', traceId: 'other run' }]
  ]
  const urls = []
  const events = await readCalculationEvents(10, { env, traceId: 'run', fetcher: async url => { urls.push(new URL(url)); return ndjson(pages.shift()) } })
  assert.equal(events.length, 501, 'another run\'s event is left out')
  assert.deepEqual(urls.map(url => url.searchParams.get('afterSequence')), ['10', '510'])
  assert.equal(urls[0].searchParams.get('entity'), 'obligation_calculation')
  assert.equal(events[0].after, undefined)
  assert.deepEqual(events[0].dispatches, [{ status: 'Dispatched', date: '2026-12-22T09:01:00Z' }])
  assert.deepEqual(events[500].dispatches, [])
})

const uuidBinary = id => ({ $binary: { base64: Buffer.from(id.replace(/-/g, ''), 'hex').toString('base64'), subType: '04' } })
const calculated = (sequence, id, obligationYear) => ({ sequence, eventType: 'calculation.created', after: { submitterOrganisationId: uuidBinary(id), obligationYear } })
const submitterA = '3b9b23ec-5073-45fa-817d-bda7a42a92a8'
const submitterB = '0f2b2f5d-7a11-4a39-9d65-8d4b1f1e4a5c'

test('a calculation\'s submitter ID is read from a UUID binary or a string', () => {
  assert.equal(submitterId(uuidBinary(submitterA)), submitterA)
  assert.equal(submitterId(submitterB), submitterB)
  assert.equal(submitterId({ $uuid: submitterB }), submitterB)
  assert.equal(submitterId({ $binary: { base64: 'AAAA', subType: '03' } }), null, 'only the standard UUID subtype')
  assert.equal(submitterId(undefined), null)
})

test('the submitters calculated for a year are read from every calculation event, once each', async () => {
  const pages = [
    [calculated(1, submitterA, 2026), ...Array.from({ length: 498 }, (_, i) => calculated(2 + i, submitterB, 2027)), calculated(500, submitterA, 2026)],
    [calculated(501, submitterB, 2026)]
  ]
  const urls = []
  const submitters = await readCalculatedSubmitters(2026, { env, fetcher: async url => { urls.push(new URL(url)); return ndjson(pages.shift()) } })
  assert.deepEqual(submitters, [submitterA, submitterB])
  assert.deepEqual(urls.map(url => url.searchParams.get('afterSequence')), ['0', '500'])
  await assert.rejects(readCalculatedSubmitters(2026, { env, fetcher: async () => ndjson([{ sequence: 7, after: { obligationYear: 2026 } }]) }), /audit event 7 has no readable submitter ID/)
})

test('the year\'s calculations are deleted one submitter at a time', async () => {
  const deletes = []
  const fetcher = async (url, options = {}) => {
    if (options.method !== 'DELETE') return ndjson([calculated(1, submitterA, 2026), calculated(2, submitterB, 2026)])
    deletes.push([url, options.headers.Authorization])
    return json(null, url.includes(submitterA) ? 204 : 404)
  }
  assert.deepEqual(await deleteCalculations(2026, { env, fetcher }), { submitters: 2, deleted: 1, notFound: 1 })
  assert.deepEqual(deletes.map(([url]) => url), [
    `http://backend/obligation-calculations?submitterOrganisationId=${submitterA}&obligationYear=2026`,
    `http://backend/obligation-calculations?submitterOrganisationId=${submitterB}&obligationYear=2026`])
  assert.ok(deletes.every(([, authorization]) => authorization), 'sent with the API credentials')
  await assert.rejects(deleteCalculations(2026, { env, fetcher: async (url, options = {}) => options.method === 'DELETE' ? json(null, 403) : ndjson([calculated(1, submitterA, 2026)]) }),
    /DELETE \/obligation-calculations failed: 403/)
})

const instruction = (overrides = {}) => ({ id: 'abc', status: 'Pending', failureCount: 0, createdAt: '2026-12-22T09:00:00Z', correlationId: 'run', ...overrides })
const sent = date => [{ status: 'Dispatched', date }]
const events = (created, updated) => [
  ...Array.from({ length: created }, () => ({ eventType: 'calculation.created', traceId: 'run', recordedAt: '2026-12-22T09:01:00Z', dispatches: sent('2026-12-22T09:01:02Z') })),
  ...Array.from({ length: updated }, () => ({ eventType: 'calculation.updated', traceId: 'run', recordedAt: '2026-12-22T09:04:30Z', dispatches: sent('2026-12-22T09:04:33Z') }))
]
const before = { yearCalls: 1 }

test('the window records the packaging calls and the calculation events it saw', () => {
  const result = observe({ datasetBefore: before, datasetAfter: { yearCalls: 2 }, events: events(2, 43) })
  assert.equal(result.passed, true)
  assert.equal(result.packagingCalls, 1)
  assert.deepEqual(result.events, { created: 2, updated: 43, dispatched: 45, failed: 0, deadLettered: 0,
    firstRecordedAt: '2026-12-22T09:01:00Z', lastRecordedAt: '2026-12-22T09:04:30Z',
    firstDispatchedAt: '2026-12-22T09:01:02Z', lastDispatchedAt: '2026-12-22T09:04:33Z' })
})

test('the window fails when a calculation was not sent to the analytics queue', () => {
  const after = { yearCalls: 2 }
  const failing = [...events(2, 42), { eventType: 'calculation.updated', dispatches: [{ status: 'Failed', date: '2026-12-22T09:05:00Z' }] }]
  const failed = observe({ datasetBefore: before, datasetAfter: after, events: failing })
  assert.equal(failed.passed, false)
  assert.equal(failed.events.dispatched, 44)
  assert.equal(failed.events.failed, 1)
  assert.equal(failed.checks.find(check => !check.passed).name, 'Every created or updated calculation was sent to the analytics queue')
  const notYet = observe({ datasetBefore: before, datasetAfter: after, events: [...events(2, 42), { eventType: 'calculation.updated', dispatches: [] }] })
  assert.equal(notYet.passed, false)
  const deadLettered = observe({ datasetBefore: before, datasetAfter: after, events: [...events(2, 42), { eventType: 'calculation.updated', dispatches: [{ status: 'DeadLettered' }] }] })
  assert.equal(deadLettered.events.deadLettered, 1)
  assert.equal(deadLettered.passed, false)
})

test('a later run must update the submitters the stub changed', () => {
  const changed = observe({ datasetBefore: before, datasetAfter: { yearCalls: 2 }, events: events(2, 43), number: 2 })
  assert.equal(changed.passed, true)
  assert.equal(changed.checks.at(-1).detail, '43 updated and 2 created')
  const unchanged = observe({ datasetBefore: before, datasetAfter: { yearCalls: 2 }, events: [], number: 3 })
  assert.deepEqual(unchanged.checks.filter(check => !check.passed).map(check => check.name), ['The run updated the changed submitters'])
  assert.equal(observe({ datasetBefore: before, datasetAfter: { yearCalls: 2 }, events: [] }).passed, true, 'the first run has no such check')
})

test('the first run after a reset must create a calculation for every submitter', () => {
  const summary = { yearCalls: 0, submitters: 500 }
  const check = result => result.checks.find(c => c.name === 'The first run created a calculation for every submitter')
  const first = observe({ datasetBefore: summary, datasetAfter: { yearCalls: 1 }, events: events(500, 0), firstCalculation: true })
  assert.equal(first.passed, true)
  assert.equal(check(first).detail.startsWith('500 created and 0 updated, of 500 submitters'), true)
  // a year calculated before: the same IDs, so nothing is created
  const calculatedBefore = observe({ datasetBefore: summary, datasetAfter: { yearCalls: 1 }, events: [], firstCalculation: true })
  assert.equal(calculatedBefore.passed, false)
  assert.match(check(calculatedBefore).detail, /0 created and 0 updated, of 500 submitters\. If the year's calculations were not deleted before the run, check DeleteObligationCalculation is allowed/)
  assert.equal(observe({ datasetBefore: summary, datasetAfter: { yearCalls: 1 }, events: events(2, 498), firstCalculation: true }).passed, false, 'updates mean the year had calculations')
  assert.equal(check(observe({ datasetBefore: { yearCalls: 0 }, datasetAfter: { yearCalls: 1 }, events: events(500, 0), firstCalculation: true })).detail, 'The stub summary was not read')
  assert.equal(check(observe({ datasetBefore: summary, datasetAfter: { yearCalls: 1 }, events: [] })), undefined, 'no check without a reset')
})

test('the window fails when the run never read the packaging data', () => {
  const result = observe({ datasetBefore: before, datasetAfter: before, events: [] })
  assert.equal(result.passed, false)
  assert.deepEqual(result.checks.filter(check => !check.passed).map(check => check.name), ['The run read the packaging data'])
  assert.equal(result.events.lastRecordedAt, null)
})

test('a stub summary without the counts fails the packaging check', () => {
  const result = observe({ datasetBefore: {}, datasetAfter: { yearCalls: 1 }, events: [] })
  assert.equal(result.passed, false)
  assert.equal(result.packagingCalls, null)
  assert.equal(result.checks[1].detail, 'The stub summary was not read')
})

test('JUnit has a case per check and records failures', () => {
  const xml = junit({ runs: [{ number: 1, result: { checks: [{ name: 'A', passed: true }, { name: 'B <b>', passed: false, detail: 'why' }] } }] })
  assert.match(xml, /tests="2" failures="1"/)
  assert.match(xml, /Run 1: B &lt;b&gt;/)
  assert.match(junit({ error: 'Insufficient runner time budget' }), /tests="1" failures="1".*The first run was started.*Insufficient/s)
  assert.match(junit({ runs: [{ number: 1, error: 'Stub unreachable' }] }), /tests="1" failures="1".*Run 1: The run was started.*Stub unreachable/s)
  const afterStart = junit({ runs: [{ number: 2, instruction: { id: 'abc' }, error: 'GET /admin/audit-events failed: 503' }] })
  assert.match(afterStart, /tests="2" failures="1"/)
  assert.match(afterStart, /name="Run 2: The run was started"><\/testcase>.*name="Run 2: The window was recorded"><failure message="GET \/admin\/audit-events failed: 503"/s)
})

test('a session passes only when every planned run passed', () => {
  const passed = number => ({ number, result: { passed: true } })
  assert.equal(sessionPassed({ settings: { runs: 3 }, runs: [passed(1), passed(2), passed(3)] }), true)
  assert.equal(sessionPassed({ settings: { runs: 3 }, runs: [passed(1), { number: 2, error: 'stopped' }] }), false)
  assert.equal(sessionPassed({ settings: { runs: 3 }, runs: [passed(1), passed(2), { number: 3, result: { passed: false } }] }), false)
  assert.equal(sessionPassed({ settings: { runs: 1 }, runs: [], error: 'budget' }), false)
})

test('a session resets the stub, runs the first calculation, then two more on the changed data, and writes one report', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  const calls = []
  const summaries = [0, 1, 1, 2, 2, 3].map(yearCalls => ({ packagingYear: 2025, submitters: 500, directRegistrants: 483, yearCalls, lastDelayMs: yearCalls ? 13485 : undefined }))
  const otherRun = { sequence: 99, eventType: 'calculation.updated', traceId: 'someone else', dispatches: sent('2026-12-22T09:30:00Z') }
  const counters = [41, 470, 520]
  const runIds = ['first', 'second', 'third']
  const queued = () => { const id = runIds.shift(); return json(instruction({ id, correlationId: id, createdAt: new Date(clock).toISOString() })) }
  const tagged = (list, traceId) => list.map(event => ({ ...event, traceId }))
  const responses = {
    'POST http://stub/admin/packaging/reset': () => json(null, 204),
    'GET http://stub/admin/packaging/2025': () => json(summaries.shift()),
    // the year's earlier calculations are deleted before the first run; another year's are kept
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=0&limit=500': () =>
      ndjson([calculated(1, submitterA, 2026), calculated(2, submitterB, 2025)]),
    [`DELETE http://backend/obligation-calculations?submitterOrganisationId=${submitterA}&obligationYear=2026`]: () => json(null, 204),
    'GET http://backend/admin/audit-events/counter': () => json({ id: 'audit_event', sequence: counters.shift() }),
    'POST http://backend/admin/obligation-calculations?obligationYear=2026': queued,
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=41&limit=500': () => ndjson([...tagged(events(500, 0), 'first'), otherRun]),
    // a full page of 500 asks for the next one
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=99&limit=500': () => ndjson([]),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=470&limit=500': () => ndjson(tagged(events(2, 43), 'second')),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=520&limit=500': () => ndjson(tagged(events(2, 40), 'third'))
  }
  const fetcher = async (url, options = {}) => {
    const key = `${options.method ?? 'GET'} ${url}`
    calls.push(key)
    assert.ok(responses[key], key)
    return responses[key]()
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_YEAR: '2026', OBLIGATION_CALCULATION_BUILDS: 'waste-obligations 1.2.3, epr-azure-stub 4.5.6', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    assert.equal(code, 0)
    assert.equal(calls[0], 'POST http://stub/admin/packaging/reset')
    assert.equal(calls.filter(call => call.endsWith('/admin/packaging/reset')).length, 1, 'only the first run resets the stub')
    assert.deepEqual(calls.filter(call => call.startsWith('DELETE ')).length, 1, 'only the first run deletes, and only that year')
    assert.ok(calls.indexOf(`DELETE http://backend/obligation-calculations?submitterOrganisationId=${submitterA}&obligationYear=2026`) < calls.indexOf('POST http://backend/admin/obligation-calculations?obligationYear=2026'),
      'deleted before the run is queued')
    assert.ok(!calls.some(call => call.includes('/admin/obligation-calculations/')), 'no read of the run')
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.deepEqual(session.runs.map(run => [run.number, run.resetStub, run.result.passed, run.result.packagingCalls]),
      [[1, true, true, 1], [2, false, true, 1], [3, false, true, 1]])
    assert.deepEqual(session.runs.map(run => [run.result.events.created, run.result.events.updated]), [[500, 0], [2, 43], [2, 40]], 'another run\'s event is left out')
    assert.deepEqual(session.runs.map(run => [run.instruction.createdAt, run.windowEndsAt]), [
      ['2026-12-22T09:00:00.000Z', '2026-12-22T09:20:00.000Z'],
      ['2026-12-22T09:20:00.000Z', '2026-12-22T09:40:00.000Z'],
      ['2026-12-22T09:40:00.000Z', '2026-12-22T10:00:00.000Z']])
    const html = await readFile(path.join(directory, 'index.html'), 'utf8')
    assert.match(html, /Obligation year 2026 .* 3 of 3 run\(s\) · PASS/)
    assert.match(html, /Run 3<\/h2>/)
    assert.match(html, /ObligationCalculationSubmitterOutcome/)
    assert.match(html, /waste-obligations 1\.2\.3, epr-azure-stub 4\.5\.6/)
    assert.match(html, /1 deleted, 0 already gone, of 1 submitters calculated for the year before/)
    assert.match(await readFile(path.join(directory, 'junit.xml'), 'utf8'), /tests="12" failures="0"/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a session stops after a run that cannot be started and fails', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  let posts = 0
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (url.endsWith('/admin/packaging/reset')) return json(null, 204)
    // the second create finds the first run still running
    if (options.method === 'POST') return json(posts++ ? instruction({ status: 'Running', createdAt: '2026-12-22T09:00:00Z' }) : instruction({ createdAt: new Date(clock).toISOString() }))
    if (url.includes('/admin/audit-events?')) return ndjson(/afterSequence=[01]&/.test(url) ? events(500, 0).map((event, i) => ({ ...event, sequence: i + 2 })) : [])
    return json({ submitters: 500, directRegistrants: 483, yearCalls: posts })
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    assert.equal(code, 1)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.equal(session.runs.length, 2, 'no third run')
    assert.equal(session.runs[0].result.passed, true)
    assert.match(session.runs[1].error, /already Running/)
    assert.match(await readFile(path.join(directory, 'index.html'), 'utf8'), /2 of 3 run\(s\) · FAIL/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run reads events from the start when no audit event has been recorded yet', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const urls = []
  let stubReads = 0
  const fetcher = async (url, options = {}) => {
    urls.push(url)
    if (url.endsWith('/counter')) return json(null, 404)
    if (url.endsWith('/admin/packaging/reset')) return json(null, 204)
    if (options.method === 'POST') return json(instruction())
    if (url.includes('/admin/audit-events?')) return ndjson(/afterSequence=[01]&/.test(url) ? events(500, 0).map((event, i) => ({ ...event, sequence: i + 2 })) : [])
    return json({ submitters: 500, directRegistrants: 483, yearCalls: stubReads++ })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RUNS: '1', OBLIGATION_CALCULATION_WINDOW_MINUTES: '1', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async () => {}, now: () => Date.parse('2026-12-22T09:00:00Z') }), 0)
    assert.ok(urls.some(url => url.includes('afterSequence=0')))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops when a run for the year is already running', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let slept = false
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (options.method === 'POST') return json(instruction({ status: 'Running' }))
    if (url.includes('/admin/audit-events?')) return ndjson([])
    return json({ submitters: 500, directRegistrants: 483 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => { slept = true } }), 1)
    assert.equal(slept, false)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.runs[0].error, /already Running/)
    assert.equal(session.runs.length, 1)
    assert.match(await readFile(path.join(directory, 'junit.xml'), 'utf8'), /Run 1: The run was started.*already Running/s)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops when the year already has a pending run it did not queue', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let slept = false
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (options.method === 'POST') return json(instruction({ createdAt: '2026-12-22T08:00:00Z' }))
    if (url.includes('/admin/audit-events?')) return ndjson([])
    return json({ submitters: 500, directRegistrants: 483 })
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async () => { slept = true }, now: () => Date.parse('2026-12-22T09:00:00Z') })
    assert.equal(code, 1)
    assert.equal(slept, false)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.runs[0].error, /queued at 2026-12-22T08:00:00Z was already Pending/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops before starting when the window and the reserve do not fit the task budget', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const calls = []
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '40', LOAD_TEST_TASK_BUDGET_SECONDS: '6600', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher: async url => { calls.push(url); return json({}) }, sleep: async () => {} })
    assert.equal(code, 1)
    assert.deepEqual(calls, [])
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.error, /Insufficient runner time budget/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run says when calculation processing is off', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (url.includes('/admin/obligation-calculations')) return json(null, 409)
    if (options.method === 'POST') return json(null, 204)
    if (url.includes('/admin/audit-events?')) return ndjson([])
    return json({ submitters: 500, directRegistrants: 483 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => {} }), 1)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.runs[0].error, /Calculation processing is off/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const headroomRun = async (appliedDirectRegistrants) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  const bodies = []
  const summaries = [
    { packagingYear: 2025, submitters: appliedDirectRegistrants + 17, directRegistrants: appliedDirectRegistrants, complianceSchemes: 17, yearCalls: 0, comparisonReads: 0, comparisonResults: 0 },
    { packagingYear: 2025, submitters: 500, directRegistrants: 483, complianceSchemes: 17, yearCalls: 1, comparisonReads: 500, comparisonResults: 500, lastDelayMs: 13485 }
  ]
  const responses = {
    'POST http://stub/admin/packaging/reset': () => json(null, 204),
    'GET http://stub/admin/packaging/2025': () => json(summaries.shift()),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=0&limit=500': () => ndjson([]),
    'GET http://backend/admin/audit-events/counter': () => json({ id: 'audit_event', sequence: 41 }),
    'POST http://backend/admin/obligation-calculations?obligationYear=2026': () => json(instruction()),
    // 500 events fill a page, so the run reads the next (empty) page too
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=41&limit=500': () =>
      ndjson(events(500, 0).map((event, index) => ({ ...event, sequence: 42 + index }))),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=541&limit=500': () => ndjson([])
  }
  const fetcher = async (url, options = {}) => {
    const key = `${options.method ?? 'GET'} ${url}`
    if (key.startsWith('POST http://stub/')) bodies.push({ body: options.body, contentType: options.headers?.['Content-Type'] })
    assert.ok(responses[key], key)
    return responses[key]()
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_YEAR: '2026', OBLIGATION_CALCULATION_RUNS: '1', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    const html = await readFile(path.join(directory, 'index.html'), 'utf8')
    return { code, bodies, session, html }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test('by default the reset asks the stub for 500 submitters and the report records it', async () => {
  const { code, bodies, session, html } = await headroomRun(483)
  assert.equal(code, 0)
  assert.deepEqual(bodies, [{ body: JSON.stringify({ directRegistrants: 483 }), contentType: 'application/json' }])
  assert.equal(session.settings.directRegistrants, 483)
  assert.equal(session.runs[0].result.events.created, 500)
  assert.match(html, /483 direct registrants and the stub&#39;s compliance schemes/)
})

test('a run stops before the calculation when the stub did not apply the size', async () => {
  const { code, session } = await headroomRun(411)
  assert.equal(code, 1)
  assert.match(session.runs[0].error, /asked for 483 direct registrants but the stub has 411/)
  assert.equal(session.runs[0].instruction, undefined, 'no calculation queued')
})
