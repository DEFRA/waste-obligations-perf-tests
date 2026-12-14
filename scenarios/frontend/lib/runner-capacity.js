import { readFile } from 'node:fs/promises'

import { cgroupSnapshot } from './runner-cgroups.js'

export function runnerSnapshot(read = readFile) {
  return cgroupSnapshot(read)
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

export function capacityLabel({ cpuLimit, memoryBytes, periods, throttled, averageVcpu, cgroupPeakBytes, oomKills, sources = {}, unavailable = {} }) {
  function memoryLabel(bytes) {
    if (bytes == null) return 'unknown'
    if (bytes < 2 ** 30) return (bytes / 2 ** 20).toFixed(1) + ' MiB'
    return (bytes / 2 ** 30).toFixed(1) + ' GiB'
  }
  const cpu = cpuLimit ? cpuLimit + ' vCPU' : 'unknown'
  const pressure = periods ? `${throttled}/${periods} (${(100 * throttled / periods).toFixed(1)}%)` : 'unknown'
  const average = averageVcpu == null ? 'unknown' : averageVcpu.toFixed(2) + ' vCPU'
  const origin = key => sources[key] ?? unavailable[key]
  const detail = key => origin(key) ? ' (' + origin(key) + ')' : ''
  return `CPU limit ${cpu}${detail('cpuLimit')} · memory limit ${memoryLabel(memoryBytes)}${detail('memoryBytes')} · CPU periods throttled ${pressure}${detail('periods')} · average CPU ${average} · cgroup lifetime peak ${memoryLabel(cgroupPeakBytes)} · OOM kills ${oomKills ?? 'unknown'}`
}

// Task CPU is in vCPUs and memory in MiB. Container CPU shares are not a limit.
// Query after both samples so metadata latency cannot move scheduled starts.
async function taskLimits(uri, request) {
  if (!uri) return { error: 'metadata endpoint not configured' }
  try {
    const url = new URL(uri)
    if (url.origin !== 'http://169.254.170.2' || url.username || url.password ||
        !/^\/v[34]\/[\w-]+\/?$/.test(url.pathname) || url.search || url.hash) {
      return { error: 'unsupported metadata endpoint' }
    }
    url.pathname = url.pathname.replace(/\/$/, '') + '/task'
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(1000) })
    if (!response.ok) return { error: 'metadata request failed' }
    const { Limits } = await response.json()
    const cpu = Limits?.CPU
    const memory = Limits?.Memory
    return {
      cpuLimit: Number.isFinite(cpu) && cpu > 0 ? cpu : null,
      memoryBytes: Number.isSafeInteger(memory) && memory > 0 && Number.isSafeInteger(memory * 2 ** 20)
        ? memory * 2 ** 20 : null
    }
  } catch (error) {
    return { error: error.name === 'TimeoutError' ? 'metadata timeout' : 'metadata unavailable' }
  }
}

export async function reportedCapacity(start, end, env = process.env, request = fetch) {
  const result = runnerCapacity(start, end)
  const sources = { startedAtMs: 'runner clock', elapsedMs: 'runner clock' }
  const unavailable = {}
  const limits = result.cpuLimit && result.memoryBytes ? {} :
    await taskLimits(env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI, request)
  for (const [key, controller] of [['cpuLimit', 'cpu'], ['memoryBytes', 'memory']]) {
    if (result[key] != null) {
      sources[key] = start.sources?.[controller] ?? 'cgroup'
    } else if (limits[key] != null) {
      result[key] = limits[key]
      sources[key] = 'ECS task'
    } else {
      unavailable[key] = (start.issues?.[key] ?? 'no valid cgroup limit') + ', ' + (limits.error ?? 'task limit missing')
    }
  }
  for (const [controller, fields] of Object.entries({
    cpu: ['periods', 'throttled', 'throttledUsec'],
    usage: ['usageUsec', 'averageVcpu'],
    memory: ['memoryStartBytes', 'memoryEndBytes', 'cgroupPeakBytes', 'oomKills']
  })) {
    for (const field of fields) {
      if (result[field] != null) {
        const sample = field === 'memoryStartBytes' ? start : end
        sources[field] = sample.sources?.[controller] ?? 'cgroup'
      } else {
        const file = controller === 'usage' && start.sources?.usage === 'cgroup v1' ? 'cpuacct.usage' : 'cpu.stat'
        unavailable[field] = controller === 'memory' ? 'missing or invalid memory counter' :
          start.issues?.[file] ?? end.issues?.[file] ?? 'missing, reset or inconsistent counter'
      }
    }
  }
  if (result.periods == null && delta(start.periods, end.periods) === 0) {
    unavailable.periods = unavailable.throttled = 'no quota periods elapsed'
  }
  if (!result.elapsedMs) unavailable.averageVcpu = 'no valid elapsed time'
  return { ...result, sources, unavailable, diagnostics: { start: start.issues, end: end.issues } }
}
