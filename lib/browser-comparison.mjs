// Reporting thresholds only. These never determine whether a load test passes.
export const minimumSamples = 20
export const major = { percent: 25, ms: 100 }
export const moderate = { percent: 10, ms: 50 }

export function percentage(now, before) {
  if (!Number.isFinite(now) || now < 0 || !Number.isFinite(before) || before <= 0) return
  return 100 * (now - before) / before
}

export function compareTiming(now, before) {
  const percent = percentage(now?.p95, before?.p95)
  const samples = [before?.count, now?.count]
  if (percent === undefined || !samples.every(n => Number.isInteger(n) && n >= minimumSamples)) {
    return { samples, percent, assessment: 'Insufficient data', insufficient: true }
  }
  const ms = now.p95 - before.p95
  const meets = rule => Math.abs(ms) >= rule.ms && Math.abs(percent) >= rule.percent
  const direction = ms > 0 ? 'regression' : 'improvement'
  const assessment = meets(major) ? 'Major ' + direction
    : meets(moderate) ? (ms > 0 ? 'Regression' : 'Improvement') : 'Stable'
  return { samples, ms, percent, assessment, direction: meets(moderate) ? direction : undefined }
}

export function peakIndex(stages) {
  const peak = Math.max(...stages.map(s => s.rate))
  return stages.findIndex(s => s.rate === peak)
}

const key = m => JSON.stringify([m.accountType, m.journey, m.step])
const metrics = stage => [...stage.metrics, ...(stage.pages ?? [])]

export function match(stage, previous) {
  const old = new Map(previous ? metrics(previous).map(m => [key(m), m]) : [])
  const pairs = metrics(stage).map(now => {
    const before = old.get(key(now))
    old.delete(key(now))
    return { now, before }
  })
  for (const before of old.values()) pairs.push({ before })
  return pairs
}

export function comparisonWarning(run, previous) {
  if (run.latency !== previous.latency) return 'Simulated delay changed.'
  if (['cpuLimit', 'memoryBytes'].some(k => run.capacity?.[k] !== previous.capacity?.[k])) {
    return 'Runner capacity changed.'
  }
  for (const w of [...run.workloads, ...previous.workloads]) {
    if (w.result !== 'PASS' || w.stages.some(s => s.failed || s.missed || s.firstFailure ||
      !Number.isFinite(s.planned) || s.completed !== s.planned || s.metrics.some(m => m.failed || m.status === 'FAIL' || m.status === 'FAIL (P95)'))) {
      return 'Both runs must pass and complete all scheduled journeys.'
    }
  }
}

// The report checks workload identity and schedules before pairing stages.
export function compareWorkloads(run, previous) {
  const activities = []
  const actions = []
  run.workloads.forEach((workload, i) => {
    const stages = workload.stages
    const prior = previous.workloads[i].stages
    const peak = peakIndex(stages)
    for (const name of ['pages', 'downloads', 'declarations']) {
      if (![...stages, ...prior].some(s => s.waits?.[name]?.count)) continue
      const changes = stages.map((s, j) => compareTiming(s.waits?.[name], prior[j].waits?.[name]))
      const comparable = changes.filter(c => !c.insufficient)
      const consistent = comparable.length >= 2 && comparable.every(c => c.direction === comparable[0].direction)
        ? comparable[0].direction : undefined
      activities.push({ name, peak, now: stages[peak].waits?.[name], before: prior[peak].waits?.[name],
        changes, consistent, compared: comparable.length })
    }
    for (const { now, before } of match(stages[peak], prior[peak])) {
      if (!now?.step || !before) continue
      const change = compareTiming(now, before)
      if (change.direction) actions.push({ now, before, peak, change, workloadIndex: i, id: workload.kind + key(now) })
    }
  })
  actions.sort((a, b) => Math.abs(b.change.ms) - Math.abs(a.change.ms) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { activities, actions }
}
