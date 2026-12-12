import assert from 'node:assert/strict'
import test from 'node:test'
import { runnerSnapshot, runnerCapacity, capacityLabel } from './runner-capacity.js'

test('reports only throttling periods inside the workload', async () => {
  const start = await runnerSnapshot(async file => ({
    'cpu.max': '400000 100000\n',
    'memory.max': '8589934592\n',
    'cpu.stat': 'usage_usec 672424\nnr_periods 100\nnr_throttled 4\n'
  })[file.split('/').pop()])
  const result = runnerCapacity(start, { ...start, periods: 150, throttled: 24 })
  assert.equal(capacityLabel(result), 'CPU limit 4 vCPU · memory limit 8.0 GiB · CPU periods throttled 20/50')
})

test('missing or unlimited resources are unknown and do not fail the workload', async () => {
  const start = await runnerSnapshot(async () => { throw new Error('unavailable') })
  const end = await runnerSnapshot(async () => 'max')
  for (const sample of [start, end]) {
    assert.deepEqual(runnerCapacity(sample, sample), { cpuLimit: null, memoryBytes: null, periods: null, throttled: null })
  }
})
