import assert from 'node:assert/strict'
import test from 'node:test'
import { runnerSnapshot, runnerCapacity, reportedCapacity, capacityLabel } from './runner-capacity.js'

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

function fixture(files) {
  return runnerSnapshot(async name => {
    if (Object.hasOwn(files, name)) return files[name]
    throw Object.assign(new Error('private path ' + name), { code: 'ENOENT' })
  })
}

test('v1 resolves separate mounts and converts nanosecond counters to microseconds', async () => {
  const sample = await fixture({
    '/proc/self/cgroup': '6:cpu,cpuacct:/ecs/task/container\n4:memory:/ecs/task/container',
    '/proc/self/mountinfo': [
      '10 1 0:1 /ecs/task /cg/cpu,cpuacct rw - cgroup cgroup rw,cpu,cpuacct',
      '11 1 0:2 / /cg/mem rw - cgroup cgroup rw,memory'
    ].join('\n'),
    '/cg/cpu,cpuacct/container/cpu.cfs_quota_us': '400000',
    '/cg/cpu,cpuacct/container/cpu.cfs_period_us': '100000',
    '/cg/cpu,cpuacct/container/cpu.stat': 'nr_periods 4\nnr_throttled 1\nthrottled_time 2500123',
    '/cg/cpu,cpuacct/container/cpuacct.usage': '12345678901234567',
    '/cg/mem/ecs/task/container/memory.limit_in_bytes': '8589934592',
    '/cg/mem/ecs/task/container/memory.usage_in_bytes': '120',
    '/cg/mem/ecs/task/container/memory.max_usage_in_bytes': '300',
    '/cg/mem/ecs/task/container/memory.oom_control': 'under_oom 0\noom_kill 1'
  })
  assert.equal(sample.cpuLimit, 4)
  assert.equal(sample.memoryBytes, 8 * 2 ** 30)
  assert.equal(sample.throttledUsec, 2500)
  assert.equal(sample.usageUsec, 12345678901234)
  assert.deepEqual([sample.memoryCurrentBytes, sample.cgroupPeakBytes, sample.oomKills], [120, 300, 1])
  const result = await reportedCapacity(sample, { ...sample, periods: 14, throttled: 3 }, {})
  assert.equal(result.sources.throttled, 'cgroup v1')
  assert.equal(result.throttled, 2)
  assert.equal(result.periods, 10)
})

test('nested v2 keeps the local CPU quota and fills only the missing limit from ECS', async () => {
  const sample = await fixture({
    '/proc/self/cgroup': '0::/work/runner',
    '/proc/self/mountinfo': '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw',
    '/sys/fs/cgroup/cpu.max': '1600000 100000',
    '/sys/fs/cgroup/work/runner/cpu.max': '50000 100000',
    '/sys/fs/cgroup/work/runner/memory.max': 'max',
    '/sys/fs/cgroup/work/runner/cpu.stat': 'usage_usec 30\nnr_periods 3\nnr_throttled 1'
  })
  const uri = 'http://169.254.170.2/v4/private-id'
  let called
  const result = await reportedCapacity(sample, sample, { ECS_CONTAINER_METADATA_URI_V4: uri }, async (url, opts) => {
    called = [url.href, opts.redirect, opts.signal instanceof AbortSignal]
    return Response.json({ Limits: { CPU: 8, Memory: 16384 }, TaskARN: 'private-task' })
  })
  assert.deepEqual(called, [uri + '/task', 'error', true])
  assert.equal(result.cpuLimit, 0.5)
  assert.equal(result.memoryBytes, 16 * 2 ** 30)
  assert.equal(result.sources.cpuLimit, 'cgroup v2')
  assert.equal(result.sources.memoryBytes, 'ECS task')
  assert.equal(result.unavailable.periods, 'no quota periods elapsed')
  assert.doesNotMatch(JSON.stringify(result), /private-|169\.254/)
  assert.match(capacityLabel(result), /0.5 vCPU \(cgroup v2\).*16.0 GiB \(ECS task\)/)
})

test('ECS task limits do not imply usage or throttling when local counters are inaccessible', async () => {
  const sample = await runnerSnapshot(async () => { throw Object.assign(new Error('private'), { code: 'EACCES' }) })
  const env = { ECS_CONTAINER_METADATA_URI: 'http://169.254.170.2/v3/example' }
  const result = await reportedCapacity(sample, sample, env, async () => Response.json({ Limits: { CPU: 4, Memory: 8192 } }))
  assert.equal(result.cpuLimit, 4)
  assert.equal(result.memoryBytes, 8 * 2 ** 30)
  assert.equal(result.diagnostics.start['cpu.stat'], 'permission denied')
  assert.equal(result.throttled, null)
  assert.equal(result.averageVcpu, null)
  const timeout = await reportedCapacity(sample, sample, env, async () => { throw new DOMException('private', 'TimeoutError') })
  assert.match(timeout.unavailable.cpuLimit, /metadata timeout/)
  assert.doesNotMatch(JSON.stringify(timeout), /private/)
  let calls = 0
  const blocked = await reportedCapacity(sample, sample, { ECS_CONTAINER_METADATA_URI_V4: 'https://example.org/v4/id' }, () => ++calls)
  assert.equal(calls, 0)
  assert.equal(blocked.memoryBytes, null)
})

test('unlimited v1 quotas and incomplete task metadata cannot invent a memory limit', async () => {
  const sample = await fixture({
    '/proc/self/cgroup': '1:cpu:/\n2:memory:/\n3:cpuacct:/',
    '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1',
    '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712'
  })
  const result = await reportedCapacity(sample, sample, { ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/example' },
    async () => Response.json({ Limits: { CPU: 0.25, Memory: -1 } }))
  assert.equal(result.cpuLimit, 0.25)
  assert.equal(result.memoryBytes, null)
  assert.match(result.unavailable.memoryBytes, /unlimited, task limit missing/)
})
