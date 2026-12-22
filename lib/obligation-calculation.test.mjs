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
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '90' }).windowMilliseconds, 5400000)
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2027' }).year, 2027)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2040' }), /OBLIGATION_CALCULATION_YEAR/)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '0' }), /OBLIGATION_CALCULATION_WINDOW_MINUTES/)
  assert.throws(() => calculationConfig({}), /EPR_AZURE_STUB_BASE_URL/)
})

test('calculation events are paged after the starting sequence and kept small', async () => {
  const pages = [
    Array.from({ length: 500 }, (_, i) => ({ sequence: 11 + i, eventType: 'calculation.created', after: { big: true }, dispatches: { analytics: {} } })),
    [{ sequence: 511, eventType: 'calculation.updated', dispatches: {} }]
  ]
  const urls = []
  const events = await readCalculationEvents(10, { env, fetcher: async url => { urls.push(new URL(url)); return ndjson(pages.shift()) } })
  assert.equal(events.length, 501)
  assert.deepEqual(urls.map(url => url.searchParams.get('afterSequence')), ['10', '510'])
  assert.equal(urls[0].searchParams.get('entity'), 'obligation_calculation')
  assert.equal(events[0].after, undefined)
  assert.equal(events.filter(event => event.dispatched).length, 500)
})

const instruction = (overrides = {}) => ({ id: 'abc', status: 'Pending', failureCount: 0, createdAt: '2026-12-22T09:00:00Z', ...overrides })
const events = (created, updated) => [
  ...Array.from({ length: created }, () => ({ eventType: 'calculation.created', recordedAt: '2026-12-22T09:01:00Z', dispatched: true })),
  ...Array.from({ length: updated }, () => ({ eventType: 'calculation.updated', recordedAt: '2026-12-22T09:04:30Z', dispatched: false }))
]
const before = { yearCalls: 1, comparisonReads: 428, comparisonResults: 428 }

test('the window records the packaging calls, comparisons and the calculation events it saw', () => {
  const result = observe({ datasetBefore: before, datasetAfter: { yearCalls: 2, comparisonReads: 473, comparisonResults: 473 }, events: events(2, 43) })
  assert.equal(result.passed, true)
  assert.equal(result.packagingCalls, 1)
  assert.equal(result.comparisonReads, 45)
  assert.equal(result.comparisonResults, 45)
  assert.deepEqual(result.events, { created: 2, updated: 43, dispatched: 2, firstRecordedAt: '2026-12-22T09:01:00Z', lastRecordedAt: '2026-12-22T09:04:30Z' })
})

test('the window fails when the run never read the packaging data', () => {
  const result = observe({ datasetBefore: before, datasetAfter: before, events: [] })
  assert.equal(result.passed, false)
  assert.equal(result.checks.find(check => !check.passed).name, 'The run read the packaging data')
  assert.equal(result.events.lastRecordedAt, null)
})

test('a stub summary without the counts fails the packaging check and leaves the comparisons blank', () => {
  const result = observe({ datasetBefore: {}, datasetAfter: { yearCalls: 1 }, events: [] })
  assert.equal(result.passed, false)
  assert.equal(result.packagingCalls, null)
  assert.equal(result.checks[1].detail, 'The stub summary was not read')
  assert.equal(result.comparisonReads, null)
  assert.equal(result.comparisonResults, null)
})

test('JUnit has a case per check and records failures', () => {
  const xml = junit({ result: { checks: [{ name: 'A', passed: true }, { name: 'B <b>', passed: false, detail: 'why' }] } })
  assert.match(xml, /tests="2" failures="1"/)
  assert.match(xml, /B &lt;b&gt;/)
  assert.match(junit({ error: 'Stub unreachable' }), /failures="1".*Stub unreachable/s)
})

test('a run starts the calculation, records the window and writes its report', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  const calls = []
  const summaries = [
    { packagingYear: 2025, submitters: 428, yearCalls: 0, comparisonReads: 0, comparisonResults: 0 },
    { packagingYear: 2025, submitters: 428, yearCalls: 1, comparisonReads: 428, comparisonResults: 428, lastDelayMs: 13485 }
  ]
  const responses = {
    'POST http://stub/admin/packaging/reset': () => json(null, 204),
    'GET http://stub/admin/packaging/2025': () => json(summaries.shift()),
    'GET http://backend/admin/audit-events/counter': () => json({ id: 'audit_event', sequence: 41 }),
    'POST http://backend/admin/obligation-calculations?obligationYear=2026': () => json(instruction()),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=41&limit=500': () => ndjson(events(428, 0))
  }
  const fetcher = async (url, options = {}) => {
    const key = `${options.method ?? 'GET'} ${url}`
    calls.push(key)
    assert.ok(responses[key], key)
    return responses[key]()
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_YEAR: '2026', OBLIGATION_CALCULATION_RESET_STUB: 'true', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    assert.equal(code, 0)
    assert.equal(calls[0], 'POST http://stub/admin/packaging/reset')
    assert.ok(!calls.some(call => call.includes('/admin/obligation-calculations/')), 'no read of the run')
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.equal(session.result.passed, true)
    assert.equal(session.result.packagingCalls, 1)
    assert.equal(session.result.events.created, 428)
    assert.equal(session.windowEndsAt, '2026-12-22T10:00:00.000Z')
    const html = await readFile(path.join(directory, 'index.html'), 'utf8')
    assert.match(html, /Obligation year 2026 .* PASS/)
    assert.match(html, /ObligationCalculationSubmitterOutcome/)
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
    if (options.method === 'POST') return json(instruction())
    if (url.includes('/admin/audit-events?')) return ndjson(events(428, 0))
    return json({ submitters: 428, yearCalls: stubReads++ })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_WINDOW_MINUTES: '1', OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => {} }), 0)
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
