import { readFile } from 'node:fs/promises'

// cgroup v2 files may be absent on a developer's machine or managed runner.
export async function runnerSnapshot(read = readFile) {
  const [cpu, memory, stats] = await Promise.all(['cpu.max', 'memory.max', 'cpu.stat'].map(async file => {
    try {
      return (await read('/sys/fs/cgroup/' + file, 'utf8')).trim()
    } catch {
      return ''
    }
  }))
  const [quota, period] = cpu.split(/\s+/).map(Number)
  const counters = Object.fromEntries(stats.split('\n').map(line => line.split(/\s+/)))
  return {
    cpuLimit: quota > 0 && period > 0 ? quota / period : null,
    memoryBytes: Number(memory) > 0 ? Number(memory) : null,
    periods: Number(counters.nr_periods),
    throttled: Number(counters.nr_throttled)
  }
}

export function runnerCapacity(start, end) {
  const periods = end.periods - start.periods
  const throttled = end.throttled - start.throttled
  const valid = periods > 0 && throttled >= 0 && throttled <= periods
  return {
    cpuLimit: start.cpuLimit,
    memoryBytes: start.memoryBytes,
    periods: valid ? periods : null,
    throttled: valid ? throttled : null
  }
}

export function capacityLabel({ cpuLimit, memoryBytes, periods, throttled }) {
  const memory = memoryBytes ? (memoryBytes / 2 ** 30).toFixed(1) + ' GiB' : 'unknown'
  const cpu = cpuLimit ? cpuLimit + ' vCPU' : 'unknown'
  const pressure = periods ? throttled + '/' + periods : 'unknown'
  return `CPU limit ${cpu} · memory limit ${memory} · CPU periods throttled ${pressure}`
}
