import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { calculationConfig, junit, observe, readCalculationEvents, runCalculation } from './obligation-calculation.mjs'

const env = { EPR_AZURE_STUB_BASE_URL: 'http://stub/', EPR_BACKEND_BASE_URL: 'http://backend', AUTH_TOKEN: 'token' }
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
const ndjson = items => ({ ok: true, status: 200, text: async () => items.map(item => JSON.stringify(item) + '\n').join('') })

test('configuration defaults to the current obligation year and a one-hour window', () => {
  const config = calculationConfig(env, new Date('2026-12-22T09:00:00Z'))
  assert.equal(config.year, 2026)
  assert.equal(config.windowMilliseconds, 3600000)
  assert.equal(config.stubUrl, 'http://stub')
  assert.equal(config.resetStub, true)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_RESET_STUB: 'false' }).resetStub, false)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '90' }).windowMilliseconds, 5400000)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2027' }).year, 2027)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2040' }), /OBLIGATION_CALCULATION_YEAR/)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '0' }), /OBLIGATION_CALCULATION_WINDOW_MINUTES/)
  assert.throws(() => calculationConfig({}), /EPR_AZURE_STUB_BASE_URL/)
})

test('a headroom run sets the direct registrants through the stub reset', () => {
  assert.equal(calculationConfig(env).directRegistrants, null)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: '483' }).directRegistrants, 483)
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

const instruction = (overrides = {}) => ({ id: 'abc', status: 'Pending', failureCount: 0, createdAt: '2026-12-22T09:00:00Z', correlationId: 'run', ...overrides })
const sent = date => [{ status: 'Dispatched', date }]
const events = (created, updated) => [
  ...Array.from({ length: created }, () => ({ eventType: 'calculation.created', traceId: 'run', recordedAt: '2026-12-22T09:01:00Z', dispatches: sent('2026-12-22T09:01:02Z') })),
  ...Array.from({ length: updated }, () => ({ eventType: 'calculation.updated', traceId: 'run', recordedAt: '2026-12-22T09:04:30Z', dispatches: sent('2026-12-22T09:04:33Z') }))
]
const before = { yearCalls: 1, comparisonReads: 428, comparisonResults: 428 }

test('the window records the packaging calls, comparisons and the calculation events it saw', () => {
  const result = observe({ datasetBefore: before, datasetAfter: { yearCalls: 2, comparisonReads: 473, comparisonResults: 473 }, events: events(2, 43) })
  assert.equal(result.passed, true)
  assert.equal(result.packagingCalls, 1)
  assert.equal(result.comparisonReads, 45)
  assert.equal(result.comparisonResults, 45)
  assert.deepEqual(result.events, { created: 2, updated: 43, dispatched: 45, failed: 0, deadLettered: 0,
    firstRecordedAt: '2026-12-22T09:01:00Z', lastRecordedAt: '2026-12-22T09:04:30Z',
    firstDispatchedAt: '2026-12-22T09:01:02Z', lastDispatchedAt: '2026-12-22T09:04:33Z' })
})

test('the window fails when a calculation was not sent to the analytics queue', () => {
  const after = { yearCalls: 2, comparisonResults: 473 }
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

test('the window fails when the comparisons with Azure had not caught up by its end', () => {
  const result = observe({ datasetBefore: { yearCalls: 0, comparisonResults: 0 }, datasetAfter: { yearCalls: 1, comparisonResults: 351 }, events: events(428, 0) })
  assert.equal(result.passed, false)
  assert.deepEqual(result.checks.filter(check => !check.passed).map(check => check.detail), ['351 comparison result(s) for 428 created or updated'])
})

test('the window fails when the run never read the packaging data', () => {
  const result = observe({ datasetBefore: before, datasetAfter: before, events: [] })
  assert.equal(result.passed, false)
  assert.deepEqual(result.checks.filter(check => !check.passed).map(check => check.name), ['The run read the packaging data'])
  assert.equal(result.events.lastRecordedAt, null)
})

test('a stub summary without the counts fails the packaging check and leaves the comparisons blank', () => {
  const result = observe({ datasetBefore: {}, datasetAfter: { yearCalls: 1 }, events: [] })
  assert.equal(result.passed, false)
  assert.equal(result.packagingCalls, null)
  assert.equal(result.checks[1].detail, 'The stub summary was not read')
  assert.equal(result.checks[3].detail, 'The stub summary was not read')
  assert.equal(result.comparisonReads, null)
  assert.equal(result.comparisonResults, null)
})

test('JUnit has a case per check and records failures', () => {
  const xml = junit({ result: { checks: [{ name: 'A', passed: true }, { name: 'B <b>', passed: false, detail: 'why' }] } })
  assert.match(xml, /tests="2" failures="1"/)
  assert.match(xml, /B &lt;b&gt;/)
  assert.match(junit({ error: 'Stub unreachable' }), /tests="1" failures="1".*The run was started.*Stub unreachable/s)
  const afterStart = junit({ instruction: { id: 'abc' }, error: 'GET /admin/audit-events failed: 503' })
  assert.match(afterStart, /tests="2" failures="1"/)
  assert.match(afterStart, /name="The run was started"><\/testcase>.*name="The window was recorded"><failure message="GET \/admin\/audit-events failed: 503"/s)
})

test('a run starts the calculation, records the window and writes its report', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  const calls = []
  const summaries = [
    { packagingYear: 2025, submitters: 428, yearCalls: 0, comparisonReads: 0, comparisonResults: 0 },
    { packagingYear: 2025, submitters: 428, yearCalls: 1, comparisonReads: 428, comparisonResults: 428, lastDelayMs: 13485 }
  ]
  const otherRun = { sequence: 99, eventType: 'calculation.updated', traceId: 'someone else', dispatches: sent('2026-12-22T09:30:00Z') }
  const responses = {
    'POST http://stub/admin/packaging/reset': () => json(null, 204),
    'GET http://stub/admin/packaging/2025': () => json(summaries.shift()),
    'GET http://backend/admin/audit-events/counter': () => json({ id: 'audit_event', sequence: 41 }),
    'POST http://backend/admin/obligation-calculations?obligationYear=2026': () => json(instruction()),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=41&limit=500': () => ndjson([...events(428, 0), otherRun])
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
    assert.ok(!calls.some(call => call.includes('/admin/obligation-calculations/')), 'no read of the run')
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.equal(session.result.passed, true)
    assert.equal(session.result.packagingCalls, 1)
    assert.equal(session.result.events.created, 428)
    assert.equal(session.result.events.updated, 0, 'another run\'s event is left out')
    assert.equal(session.windowEndsAt, '2026-12-22T10:00:00.000Z')
    const html = await readFile(path.join(directory, 'index.html'), 'utf8')
    assert.match(html, /Obligation year 2026 .* PASS/)
    assert.match(html, /ObligationCalculationSubmitterOutcome/)
    assert.match(html, /waste-obligations 1\.2\.3, epr-azure-stub 4\.5\.6/)
    assert.match(await readFile(path.join(directory, 'junit.xml'), 'utf8'), /failures="0"/)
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
    if (url.includes('/admin/audit-events?')) return ndjson(events(428, 0))
    return json({ submitters: 428, yearCalls: stubReads, comparisonResults: 428 * stubReads++ })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '1', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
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
    return json({ submitters: 428 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => { slept = true } }), 1)
    assert.equal(slept, false)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.error, /already Running/)
    assert.match(await readFile(path.join(directory, 'junit.xml'), 'utf8'), /The run was started.*already Running/s)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops when the year already has a pending run it did not queue', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let slept = false
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (options.method === 'POST') return json(instruction({ createdAt: '2026-12-22T08:00:00Z' }))
    return json({ submitters: 428 })
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async () => { slept = true }, now: () => Date.parse('2026-12-22T09:00:00Z') })
    assert.equal(code, 1)
    assert.equal(slept, false)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.error, /queued at 2026-12-22T08:00:00Z was already Pending/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops before starting when the window and the reserve do not fit the task budget', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const calls = []
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '110', LOAD_TEST_TASK_BUDGET_SECONDS: '6600', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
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
    return json({ submitters: 428 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => {} }), 1)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.error, /Calculation processing is off/)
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
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_YEAR: '2026', OBLIGATION_CALCULATION_DIRECT_REGISTRANTS: '483', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    const html = await readFile(path.join(directory, 'index.html'), 'utf8')
    return { code, bodies, session, html }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test('a headroom run sends its size in the reset and records it', async () => {
  const { code, bodies, session, html } = await headroomRun(483)
  assert.equal(code, 0)
  assert.deepEqual(bodies, [{ body: JSON.stringify({ directRegistrants: 483 }), contentType: 'application/json' }])
  assert.equal(session.settings.directRegistrants, 483)
  assert.equal(session.result.events.created, 500)
  assert.match(html, /483 direct registrants \(headroom\)/)
})

test('a headroom run stops before the calculation when the stub did not apply its size', async () => {
  const { code, session } = await headroomRun(411)
  assert.equal(code, 1)
  assert.match(session.error, /asked for 483 direct registrants but the stub has 411/)
  assert.equal(session.instruction, undefined, 'no calculation queued')
})
