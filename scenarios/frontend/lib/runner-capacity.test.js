import assert from 'node:assert/strict'
import test from 'node:test'
import { runnerSnapshot, runnerCapacity, capacityLabel } from './runner-capacity.js'

test('derives usage, throttling and OOM deltas for the measured interval', async () => {
  const sample = await runnerSnapshot(async file => ({
    'cpu.max': '800000 100000\n',
    'memory.max': '17179869184\n',
    'memory.current': '123456\n',
    'memory.peak': '1073741824\n',
    'memory.events': 'oom 9\noom_kill 8\n',
    'cpu.stat': 'usage_usec 1000000\nnr_periods 100\nnr_throttled 4\nthrottled_usec 150\n'
  })[file.split('/').pop()])
  const start = { ...sample, sampledAtMs: 1000 }
  const end = {
    ...sample, sampledAtMs: 6000, periods: 150, throttled: 24, usageUsec: 21000000,
    throttledUsec: 123150, memoryCurrentBytes: 345678, oomKills: 9
  }
  const result = runnerCapacity(start, end)
  assert.deepEqual(result, {
    cpuLimit: 8, memoryBytes: 16 * 2 ** 30, periods: 50, throttled: 20, throttledUsec: 123000,
    startedAtMs: 1000, elapsedMs: 5000, usageUsec: 20000000, averageVcpu: 4,
    memoryStartBytes: 123456, memoryEndBytes: 345678, cgroupPeakBytes: 2 ** 30, oomKills: 1
  })
  assert.match(capacityLabel(result), /8 vCPU .*16.0 GiB .*20\/50 \(40.0%\) .*4.00 vCPU .*lifetime peak 1.0 GiB .*kills 1/)
})

test('missing, unlimited or malformed readings stay unknown across JSON boundaries', async () => {
  for (const read of [async () => { throw new Error('unavailable') }, async () => 'max',
    async () => 'nr_periods -1\nnr_throttled 2.5\nusage_usec invalid']) {
    const start = JSON.parse(JSON.stringify(await runnerSnapshot(read)))
    const result = runnerCapacity(start, { ...start, periods: 12, throttled: 2, usageUsec: 10000 })
    for (const [key, value] of Object.entries(result)) {
      if (!['startedAtMs', 'elapsedMs'].includes(key)) assert.equal(value, null, key)
    }
  }
})

test('rejects resets and inconsistent periods without discarding real zero usage', () => {
  const start = { sampledAtMs: 1, periods: 3, throttled: 2, usageUsec: 100, oomKills: 2 }
  const reset = runnerCapacity(start, { sampledAtMs: 2, periods: 4, throttled: 4, usageUsec: 1, oomKills: 0 })
  assert.equal(reset.throttled, null)
  assert.equal(reset.averageVcpu, null)
  assert.equal(reset.oomKills, null)
  const idle = runnerCapacity(start, { ...start, sampledAtMs: 101, periods: 4 })
  assert.equal(idle.averageVcpu, 0)
  assert.equal(idle.throttled, 0)
  assert.equal(idle.oomKills, 0)
  assert.equal(runnerCapacity(start, start).averageVcpu, null)
})
