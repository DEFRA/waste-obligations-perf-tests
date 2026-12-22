import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { calculationConfig, evaluate, junit, readCalculationEvents, runCalculation, waitForInstruction } from './obligation-calculation.mjs'

const env = { EPR_AZURE_STUB_BASE_URL: 'http://stub/', EPR_BACKEND_BASE_URL: 'http://backend', AUTH_TOKEN: 'token' }
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
const ndjson = items => ({ ok: true, status: 200, text: async () => items.map(item => JSON.stringify(item) + '\n').join('') })

test('configuration defaults to the current obligation year, a one-hour timeout and a 15-minute drain', () => {
  const config = calculationConfig(env, new Date('2026-12-22T09:00:00Z'))
  assert.equal(config.year, 2026)
  assert.equal(config.timeoutMilliseconds, 3600000)
  assert.equal(config.drainMilliseconds, 900000)
  assert.equal(config.stubUrl, 'http://stub')
  assert.equal(calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2027' }).year, 2027)
  assert.throws(() => calculationConfig({ ...env, OBLIGATION_CALCULATION_YEAR: '2040' }), /OBLIGATION_CALCULATION_YEAR/)
  assert.throws(() => calculationConfig({}), /EPR_AZURE_STUB_BASE_URL/)
})

test('waiting polls the instruction until it finishes, or reports a timeout', async () => {
  let clock = 0
  const statuses = ['Pending', 'Running', 'Completed']
  const seen = []
  const fetcher = async url => { seen.push(url); return json({ id: 'abc', status: statuses.shift() }) }
  const sleep = async ms => { clock += ms }
  const done = await waitForInstruction('abc', { fetcher, env, timeoutMilliseconds: 60000, pollMilliseconds: 10000, sleep, now: () => clock })
  assert.equal(done.timedOut, false)
  assert.equal(done.instruction.status, 'Completed')
  assert.equal(seen.length, 3)
  assert.equal(seen[0], 'http://backend/admin/obligation-calculations/abc')

  clock = 0
  const stuck = await waitForInstruction('abc', { fetcher: async () => json({ status: 'Running' }), env, timeoutMilliseconds: 30000, pollMilliseconds: 10000, sleep, now: () => clock })
  assert.equal(stuck.timedOut, true)
  assert.equal(stuck.instruction.status, 'Running')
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

const instruction = (overrides = {}) => ({
  id: 'abc', status: 'Completed', failureCount: 0, createdAt: '2026-12-22T09:00:00Z',
  startedAt: '2026-12-22T09:00:08Z', completedAt: '2026-12-22T09:04:31Z',
  submitters: { created: 2, updated: 43, unchanged: 385, failed: 0 }, ...overrides
})
const events = (created, updated) => [
  ...Array.from({ length: created }, () => ({ eventType: 'calculation.created', recordedAt: '2026-12-22T09:01:00Z' })),
  ...Array.from({ length: updated }, () => ({ eventType: 'calculation.updated', recordedAt: '2026-12-22T09:04:30Z' }))
]

test('a run passes when it completes, every submitter is calculated and each change has an event', () => {
  const result = evaluate({ instruction: instruction(), timedOut: false, dataset: { submitters: 430 }, events: events(2, 43) })
  assert.equal(result.passed, true)
  assert.deepEqual(result.timings, { queuedSeconds: 8, runSeconds: 263, totalSeconds: 271 })
  assert.equal(result.events.lastRecordedAt, '2026-12-22T09:04:30Z')
})

test('a run fails on a timeout, a failed submitter, a missing submitter or a missing event', () => {
  const fails = (input, check) => {
    const result = evaluate({ instruction: instruction(), timedOut: false, dataset: { submitters: 430 }, events: events(2, 43), ...input })
    assert.equal(result.passed, false)
    assert.equal(result.checks.find(item => !item.passed).name, check)
  }
  fails({ timedOut: true, instruction: instruction({ status: 'Running', completedAt: null }) }, 'The run completed')
  fails({ instruction: instruction({ status: 'Failed', failureCount: 3 }) }, 'The run completed')
  fails({ instruction: instruction({ submitters: { created: 2, updated: 43, unchanged: 384, failed: 1 } }) }, 'Every submitter was calculated')
  fails({ dataset: { submitters: 432 } }, 'Every submitter was calculated')
  fails({ events: events(2, 42) }, 'An audit event for each created or updated submitter')
})

test('JUnit has a case per check and records failures', () => {
  const xml = junit({ result: { checks: [{ name: 'A', passed: true }, { name: 'B <b>', passed: false, detail: 'why' }] } })
  assert.match(xml, /tests="2" failures="1"/)
  assert.match(xml, /B &lt;b&gt;/)
  assert.match(junit({ error: 'Stub unreachable' }), /failures="1".*Stub unreachable/s)
})

test('a run triggers the calculation, waits, drains and writes its report', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  let clock = Date.parse('2026-12-22T09:00:00Z')
  const calls = []
  const responses = {
    'POST http://stub/admin/packaging/reset': json(null, 204),
    'GET http://stub/admin/packaging/2025': json({ packagingYear: 2025, submitters: 428, comparisonReads: 0, comparisonResults: 0, lastDelayMs: 13485 }),
    'GET http://backend/admin/audit-events/counter': json({ id: 'audit_event', sequence: 41 }),
    'POST http://backend/admin/obligation-calculations?obligationYear=2026': json(instruction({ status: 'Pending', startedAt: null, completedAt: null, submitters: null })),
    'GET http://backend/admin/obligation-calculations/abc': json(instruction({ submitters: { created: 428, updated: 0, unchanged: 0, failed: 0 } })),
    'GET http://backend/admin/audit-events?entity=obligation_calculation&afterSequence=41&limit=500': ndjson(events(428, 0))
  }
  const fetcher = async (url, options = {}) => {
    const key = `${options.method ?? 'GET'} ${url}`
    calls.push(key)
    assert.ok(responses[key], key)
    return responses[key]
  }
  try {
    const code = await runCalculation({ ...env, OBLIGATION_CALCULATION_YEAR: '2026', OBLIGATION_CALCULATION_RESET_STUB: 'true', OBLIGATION_CALCULATION_RESULTS_DIR: directory },
      { fetcher, sleep: async ms => { clock += ms }, now: () => clock })
    assert.equal(code, 0)
    assert.equal(calls[0], 'POST http://stub/admin/packaging/reset')
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.equal(session.result.passed, true)
    assert.equal(session.windowEndsAt, '2026-12-22T09:15:00.000Z')
    assert.match(await readFile(path.join(directory, 'index.html'), 'utf8'), /Obligation year 2026 .* PASS/)
    assert.match(await readFile(path.join(directory, 'junit.xml'), 'utf8'), /failures="0"/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run reads events from the start when no audit event has been recorded yet', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const urls = []
  const fetcher = async (url, options = {}) => {
    urls.push(url)
    if (url.endsWith('/counter')) return json(null, 404)
    if (options.method === 'POST') return json(instruction({ status: 'Pending' }))
    if (url.includes('/admin/obligation-calculations/')) return json(instruction({ submitters: { created: 428, updated: 0, unchanged: 0, failed: 0 } }))
    if (url.includes('/admin/audit-events?')) return ndjson(events(428, 0))
    return json({ submitters: 428 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_DRAIN_MINUTES: '0', OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher, sleep: async () => {} }), 0)
    assert.ok(urls.some(url => url.includes('afterSequence=0')))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a run stops when an instruction for the year is already running', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obligation-calculation-'))
  const fetcher = async (url, options = {}) => {
    if (url.endsWith('/counter')) return json({ sequence: 1 })
    if (options.method === 'POST') return json(instruction({ status: 'Running' }))
    return json({ submitters: 428 })
  }
  try {
    assert.equal(await runCalculation({ ...env, OBLIGATION_CALCULATION_RESULTS_DIR: directory }, { fetcher }), 1)
    const session = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'))
    assert.match(session.error, /already Running/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
