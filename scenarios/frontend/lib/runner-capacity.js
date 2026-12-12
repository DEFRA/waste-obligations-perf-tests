import { readFile } from 'node:fs/promises'

function counter(raw) {
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

function counters(text) {
  return Object.fromEntries(text.split('\n').map(line => line.split(/\s+/)))
}

// cgroup v2 may be absent or only partly visible on a managed runner.
export async function runnerSnapshot(read = readFile) {
  const files = ['cpu.max', 'memory.max', 'cpu.stat', 'memory.current', 'memory.peak', 'memory.events']
  const [cpu, memory, stats, current, peak, events] = await Promise.all(files.map(async file => {
    try {
      return (await read('/sys/fs/cgroup/' + file, 'utf8')).trim()
    } catch {
      return ''
    }
  }))
  const [quota, period] = cpu.split(/\s+/).map(counter)
  const usage = counters(stats)
  return {
    sampledAtMs: Date.now(),
    cpuLimit: quota > 0 && period > 0 ? quota / period : null,
    memoryBytes: counter(memory) || null,
    periods: counter(usage.nr_periods),
    throttled: counter(usage.nr_throttled),
    throttledUsec: counter(usage.throttled_usec),
    usageUsec: counter(usage.usage_usec),
    memoryCurrentBytes: counter(current),
    cgroupPeakBytes: counter(peak),
    oomKills: counter(counters(events).oom_kill)
  }
}

// Never coerce a missing JSON counter to zero or count from container startup.
function delta(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start
    ? end - start : null
}

export function runnerCapacity(start, end) {
  const periods = delta(start.periods, end.periods)
  const throttled = delta(start.throttled, end.throttled)
  const valid = periods > 0 && throttled != null && throttled <= periods
  const elapsedMs = delta(start.sampledAtMs, end.sampledAtMs)
  const usageUsec = delta(start.usageUsec, end.usageUsec)
  return {
    cpuLimit: start.cpuLimit,
    memoryBytes: start.memoryBytes,
    periods: valid ? periods : null,
    throttled: valid ? throttled : null,
    throttledUsec: delta(start.throttledUsec, end.throttledUsec),
    startedAtMs: start.sampledAtMs ?? null,
    elapsedMs,
    usageUsec,
    averageVcpu: elapsedMs > 0 && usageUsec != null ? usageUsec / (elapsedMs * 1000) : null,
    memoryStartBytes: start.memoryCurrentBytes ?? null,
    memoryEndBytes: end.memoryCurrentBytes ?? null,
    cgroupPeakBytes: end.cgroupPeakBytes ?? null,
    oomKills: delta(start.oomKills, end.oomKills)
  }
}

export function capacityLabel({ cpuLimit, memoryBytes, periods, throttled, averageVcpu, cgroupPeakBytes, oomKills }) {
  function memoryLabel(bytes) {
    if (bytes == null) return 'unknown'
    if (bytes < 2 ** 30) return (bytes / 2 ** 20).toFixed(1) + ' MiB'
    return (bytes / 2 ** 30).toFixed(1) + ' GiB'
  }
  const cpu = cpuLimit ? cpuLimit + ' vCPU' : 'unknown'
  const pressure = periods ? `${throttled}/${periods} (${(100 * throttled / periods).toFixed(1)}%)` : 'unknown'
  const average = averageVcpu == null ? 'unknown' : averageVcpu.toFixed(2) + ' vCPU'
  return `CPU limit ${cpu} · memory limit ${memoryLabel(memoryBytes)} · CPU periods throttled ${pressure} · average CPU ${average} · cgroup lifetime peak ${memoryLabel(cgroupPeakBytes)} · OOM kills ${oomKills ?? 'unknown'}`
}
