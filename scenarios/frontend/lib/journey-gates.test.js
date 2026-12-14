import assert from 'node:assert/strict'
import test from 'node:test'
import { journeyGates } from '../tests/csoc-load-test.js'

test('journey P95 can breach when every step is fast and excludes partial journeys', () => {
  const timings = Array.from({ length: 4 }, () => ({ journeyIndex: 1, passed: true, elapsed: 800 }))
  timings.push({ journeyIndex: 2, passed: false, elapsed: 9000 })
  const gates = journeyGates([{ accountType: 'dp', timings }], 'journeyIndex', { dp: 3000, cso: 3000 })
  assert.deepEqual(gates, [
    { stage: 'run', accountType: 'dp', count: 1, p95: 3200, threshold: 3000, status: 'FAIL' },
    { stage: 'run', accountType: 'cso', count: 0, p95: null, threshold: 3000, status: 'SKIPPED' }
  ])
})
