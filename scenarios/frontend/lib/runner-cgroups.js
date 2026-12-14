import { posix as path } from 'node:path'

const root = '/sys/fs/cgroup'
const controllers = ['cpu', 'cpuacct', 'memory']

// Membership is relative to the cgroup namespace. A bind mount can expose
// only a subtree, and v1 can mount cpu and cpuacct together or separately.
function locations(membership, mountinfo) {
  const groups = new Map()
  for (const line of membership.split('\n')) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line)
    if (!match || match[2].split('/').includes('..')) continue
    for (const key of match[1].split(',')) groups.set(key, match[2])
  }
  const mounts = []
  for (const line of mountinfo.split('\n')) {
    const [fields, detail] = line.split(' - ')
    const [type, , flags] = detail?.split(' ') ?? []
    if (!['cgroup', 'cgroup2'].includes(type)) continue
    const [, , , base, dir] = fields.split(' ')
    if (!base || !dir?.startsWith('/')) continue
    mounts.push({ base, dir: dir.replaceAll('\\040', ' '), type, flags: flags?.split(',') ?? [] })
  }
  return Object.fromEntries(controllers.map(key => {
    const legacy = groups.has(key) || (!groups.has('') && mounts.some(m => m.type === 'cgroup' && m.flags.includes(key)))
    const group = groups.get(legacy ? key : '') ?? '/'
    const mount = mounts.find(m => legacy ? m.type === 'cgroup' && m.flags.includes(key) : m.type === 'cgroup2')
    const dir = mount?.dir ?? (legacy ? path.join(root, key) : root)
    const base = mount?.base ?? '/'
    const relative = group === base || group.startsWith(base + '/') ? group.slice(base.length) : group
    return [key, { legacy, dir: path.join(dir, relative) }]
  }))
}

function counter(raw, divisor = 1n) {
  if (!/^\d+$/.test(raw)) return null
  const value = Number(BigInt(raw) / divisor)
  return Number.isSafeInteger(value) ? value : null
}

export async function cgroupSnapshot(read) {
  const issues = {}
  async function file(name) {
    try {
      return (await read(name, 'utf8')).trim()
    } catch (error) {
      // Never include paths, container IDs or raw errors in published reports.
      const reason = { ENOENT: 'missing', EACCES: 'permission denied', EPERM: 'permission denied' }[error.code]
      issues[path.basename(name)] = reason ?? 'unreadable'
      return ''
    }
  }
  const [membership, mounts] = await Promise.all([file('/proc/self/cgroup'), file('/proc/self/mountinfo')])
  const { cpu, cpuacct, memory } = locations(membership, mounts)
  const [quota, period, stats, usage, limit, current, peak, events] = await Promise.all([
    file(path.join(cpu.dir, cpu.legacy ? 'cpu.cfs_quota_us' : 'cpu.max')),
    cpu.legacy && file(path.join(cpu.dir, 'cpu.cfs_period_us')),
    file(path.join(cpu.dir, 'cpu.stat')),
    cpuacct.legacy && file(path.join(cpuacct.dir, 'cpuacct.usage')),
    file(path.join(memory.dir, memory.legacy ? 'memory.limit_in_bytes' : 'memory.max')),
    file(path.join(memory.dir, memory.legacy ? 'memory.usage_in_bytes' : 'memory.current')),
    file(path.join(memory.dir, memory.legacy ? 'memory.max_usage_in_bytes' : 'memory.peak')),
    file(path.join(memory.dir, memory.legacy ? 'memory.oom_control' : 'memory.events'))
  ])
  const [amount, interval] = cpu.legacy ? [quota, period] : quota.split(/\s+/)
  const cpuLimit = counter(amount) && counter(interval) ? Number(amount) / Number(interval) : null
  const memoryBytes = counter(limit) || null
  if (!cpuLimit) {
    issues.cpuLimit = amount === 'max' || amount === '-1' ? 'unlimited' :
      issues['cpu.max'] ?? issues['cpu.cfs_quota_us'] ?? issues['cpu.cfs_period_us'] ?? 'invalid quota'
  }
  if (limit === 'max' || (memory.legacy && Number(limit) >= 2 ** 60)) {
    issues.memoryBytes = 'unlimited'
  } else if (!memoryBytes) {
    issues.memoryBytes = issues['memory.max'] ?? issues['memory.limit_in_bytes'] ?? 'invalid limit'
  }
  const counters = text => Object.fromEntries(text.split('\n').map(line => line.split(/\s+/)))
  const values = counters(stats)
  const version = controller => controller.legacy ? 'cgroup v1' : 'cgroup v2'
  return {
    sampledAtMs: Date.now(),
    sources: { cpu: version(cpu), usage: version(cpuacct), memory: version(memory) },
    issues,
    cpuLimit,
    memoryBytes: issues.memoryBytes ? null : memoryBytes,
    periods: counter(values.nr_periods),
    throttled: counter(values.nr_throttled),
    throttledUsec: cpu.legacy ? counter(values.throttled_time, 1000n) : counter(values.throttled_usec),
    usageUsec: cpuacct.legacy ? counter(usage, 1000n) : counter(values.usage_usec),
    memoryCurrentBytes: counter(current),
    cgroupPeakBytes: counter(peak),
    oomKills: counter(counters(events).oom_kill)
  }
}
