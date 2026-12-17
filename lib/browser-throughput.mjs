// Combine timestamps before taking peaks. The two profiles can reach their
// individual peaks at different times, and work can span multiple stages.
export function throughput(profiles) {
  if (!profiles.length || profiles.some(stages => !stages?.length)) return
  const origin = Math.min(...profiles.map(stages => Date.parse(stages[0].scheduledAt)))
  if (!Number.isFinite(origin)) return
  const boundaries = new Set([0])
  const events = []
  const time = ms => ms - origin
  for (const stages of profiles) {
    let offset = 0
    const release = Date.parse(stages[0].scheduledAt)
    if (release - origin > 1) return
    for (const stage of stages) {
      const start = Date.parse(stage.scheduledAt)
      if (!Number.isFinite(start) || start !== release + offset ||
          !Number.isSafeInteger(stage.durationMs) || stage.durationMs <= 0 ||
          !Array.isArray(stage.activity) || stage.activity.length !== stage.started ||
          !Number.isSafeInteger(stage.completed) || !Number.isSafeInteger(stage.failed) ||
          stage.completed + stage.failed !== stage.started) return
      let completed = 0
      for (const turn of stage.activity) {
        if (!turn || !Number.isSafeInteger(turn.startMs) || !Number.isSafeInteger(turn.endMs) ||
            turn.startMs < start || turn.endMs < turn.startMs || typeof turn.passed !== 'boolean' ||
            !Array.isArray(turn.requestMs)) return
        events.push([time(turn.startMs), 1, 0, 0], [time(turn.endMs), -1, 0, Number(turn.passed)])
        if (turn.passed) completed++
        for (const ms of turn.requestMs) {
          if (!Number.isSafeInteger(ms) || ms < turn.startMs || ms > turn.endMs) return
          events.push([time(ms), 0, 1, 0])
        }
      }
      if (completed !== stage.completed) return
      offset += stage.durationMs
      boundaries.add(offset)
    }
  }

  // Use the union of boundaries when the profiles change rates at different times.
  const edges = [...boundaries].sort((a, b) => a - b)
  events.sort((a, b) => a[0] - b[0])
  let index = 0
  let active = 0
  return edges.slice(1).map((end, i) => {
    const start = edges[i]
    const duration = end - start
    let cursor = start
    let peak = 0
    let occupied = 0
    let requests = 0
    let completed = 0
    function advance(time) {
      if (time > cursor) peak = Math.max(peak, active)
      occupied += (time - cursor) * active
      cursor = time
    }
    while (index < events.length && events[index][0] < end) {
      const [time, change, request, success] = events[index++]
      advance(time)
      active += change
      requests += request
      completed += success
    }
    advance(end)
    return { start, end, requests, completed, peak, average: occupied / duration,
      perSecond: requests * 1000 / duration, perMinute: completed * 60000 / duration }
  })
}
