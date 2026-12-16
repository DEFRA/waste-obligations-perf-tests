import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { measurePageStep, measureRequestStep } from './prn-journey-runner.js'
import { fetchPrnsCsv } from './prn-obligations-steps.js'
import { traceLog } from './response-trace.js'

const traceId = '0123456789abcdef0123456789abcdef'
const origin = 'https://test.invalid'
process.env.EPR_BASE_URL = origin

async function failure(simulate) {
  const page = new EventEmitter()
  page.mainFrame = () => page
  const step = {
    async enter() {
      simulate(({ id, status = 404, url = origin, frame = page, navigation = true, pending = false }) => {
        const request = { frame: () => frame, isNavigationRequest: () => navigation, timing: () => ({ responseStart: 42 }) }
        page.emit('request', request)
        if (!pending) page.emit('response', {
          request: () => request, status: () => status, url: () => url,
          headers: () => ({ 'x-cdp-request-id': id, cookie: 'private' })
        })
      })
      throw new Error('Timeout 30000ms exceeded')
    }
  }
  const result = await measurePageStep(page, step, {})
  assert.equal(result.passed, false)
  assert.deepEqual(page.eventNames(), [])
  assert.doesNotMatch(JSON.stringify(result), /private|test.invalid/)
  return result
}

test('the failed document retains only its own CDP trace and status', async () => {
  const row = await failure(send => {
    send({ id: 'a'.repeat(32), status: 302 })
    send({ id: traceId })
    send({ id: 'b'.repeat(32), navigation: false })
    send({ id: 'c'.repeat(32), frame: {} })
  })
  assert.equal(row.traceId, traceId)
  assert.equal(row.httpStatus, 404)
  assert.ok(Number.isSafeInteger(row.traceTime))
  assert.equal(traceLog(row), ' [HTTP 404, trace.id=' + traceId + ']')
})

test('never use an earlier response, redirect, external origin or malformed ID', async () => {
  for (const last of [{}, { id: 'private' }, { id: traceId, pending: true }, { id: traceId, status: 302 },
    { id: traceId, url: 'https://login.invalid' }, { id: '0'.repeat(32) }]) {
    const row = await failure(send => {
      send({ id: traceId, status: 200 })
      send(last)
    })
    assert.equal('traceId' in row, false)
    assert.equal('httpStatus' in row, false)
    assert.equal('traceTime' in row, false)
    assert.equal(traceLog(row), '')
  }
})

test('failed CSV requests preserve the response trace after disposal', async () => {
  let disposed = false
  const page = { request: { get: async () => ({
    status: () => 503, headers: () => ({ 'x-cdp-request-id': traceId }), dispose: async () => { disposed = true }
  }) } }
  const result = await measureRequestStep(page, { fetch: p => fetchPrnsCsv(p, '/download', 2026, false) }, {})
  assert.equal(disposed, true)
  assert.equal(result.traceId, traceId)
  assert.equal(result.httpStatus, 503)
  assert.equal(result.passed, false)
})

test('accept duplicate CDP headers only when all values agree', async () => {
  for (const separator of [', ', '\n']) {
    const same = await failure(send => send({ id: traceId + separator + traceId }))
    assert.equal(same.traceId, traceId)
    const different = await failure(send => send({ id: traceId + separator + 'a'.repeat(32) }))
    assert.equal('traceId' in different, false)
  }
})
