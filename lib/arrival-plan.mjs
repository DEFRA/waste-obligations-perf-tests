import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export function browserPlan(kind, env = process.env) {
  const prn = kind === 'prn'
  if (prn && env.PROFILE === 'prn-obligations-production-mix') {
    return arrivalPlan(1, 900000, {})
  }
  const rate = prn ? env.LOAD_TEST_PRN_RATE_PER_MINUTE ?? 5 : env.LOAD_TEST_RATE_PER_MINUTE ?? 40
  return arrivalPlan(Number(rate), Number(env.LOAD_TEST_DURATION_MS ?? 900000), {
    ...env,
    LOAD_TEST_STAGES: (prn && env.LOAD_TEST_PRN_STAGES) || env.LOAD_TEST_STAGES
  })
}

export function arrivalPlan(rate, durationMs, env = process.env) {
  thinkBounds(env)
  const stages = env.LOAD_TEST_STAGES
    ? env.LOAD_TEST_STAGES.split(',').map(value => {
        const match = /^(\d+(?:\.\d+)?)@(\d+)$/.exec(value.trim())
        if (!match) throw new Error('LOAD_TEST_STAGES expects starts/minute@seconds, e.g. 5@60,10@120')
        return { rate: Number(match[1]), durationMs: Number(match[2]) * 1000 }
      })
    : [{ rate, durationMs }]

  let totalMs = 0
  return stages.map(({ rate, durationMs }, index) => {
    if (!Number.isFinite(60000 / rate) || rate <= 0 || rate > 600) {
      throw new Error('Each arrival rate must be positive and at most 600 starts per minute')
    }
    totalMs += durationMs
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || totalMs > 7200000) {
      throw new Error('Stage durations must be positive whole milliseconds and total at most two hours')
    }
    return { name: `stage-${index + 1}`, rate, durationMs }
  })
}

export function plannedStarts({ rate, durationMs }) {
  // The first start is at zero. The end of the stage belongs to the next stage.
  // Multiply the decimal significand before dividing. Binary arithmetic
  // would make 1.1 starts/min over 30 minutes slightly more than 33.
  const [mantissa, exponent] = rate.toExponential().split('e')
  const digits = mantissa.replace('.', '')
  const scale = Number(exponent) - digits.length + 1
  const numerator = BigInt(digits) * BigInt(durationMs) * 10n ** BigInt(Math.max(0, scale))
  const denominator = 60000n * 10n ** BigInt(Math.max(0, -scale))
  return Number((numerator + denominator - 1n) / denominator)
}

export function groupTimeout(env) {
  const seconds = Number(env.LOAD_TEST_AUTH_TIMEOUT_SECONDS ?? 900)
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 7200) {
    throw new Error('LOAD_TEST_AUTH_TIMEOUT_SECONDS must be an integer between 1 and 7200')
  }
  return seconds * 1000
}

async function groupStart(env, now) {
  const dir = env.LOAD_TEST_GROUP_BARRIER
  const timeout = groupTimeout(env)
  if (!/^[a-z0-9-]+$/.test(env.PROFILE || '')) throw new Error('Invalid group profile')
  const deadline = now() + timeout
  const start = join(dir, 'start')
  writeFileSync(join(dir, env.PROFILE + '.ready'), '')
  while (now() < deadline) {
    if (existsSync(join(dir, 'abort'))) throw new Error('Group cancelled before all profiles were ready')
    if (existsSync(start)) {
      const epoch = Number(readFileSync(start, 'utf8'))
      const delay = epoch - Date.now()
      if (!Number.isSafeInteger(epoch) || epoch <= 0 || delay > timeout) {
        throw new Error('Invalid group start timestamp')
      }
      // Convert once. Subsequent ticks use monotonic elapsed time, even if
      // the wall clock changes. A late member must account for missed starts.
      return now() + delay
    }
    await sleep(50)
  }
  throw new Error('Timed out waiting for the other profiles in the group')
}

// A busy pool returns null. Work must reject on failure. Keep the original
// stage for late completions, but count overlapping work towards current peak.
export async function runPlan(plan, tryStart, { now = () => performance.now(), wait = sleep, env = process.env, onStart } = {}) {
  const stats = []
  const active = new Set()
  let index = 0
  let start = env.LOAD_TEST_GROUP_BARRIER ? await groupStart(env, now) : now()

  const origin = Date.now() - now()
  const timestamp = () => Math.floor(origin + now())
  async function until(target) {
    while (now() < target) await wait(Math.ceil(target - now()))
  }

  // Sample once at release without moving the shared schedule.
  if (onStart) {
    await until(start)
    await onStart()
  }
  for (const stage of plan) {
    await until(start)
    const row = {
      ...stage, scheduledAt: new Date(origin + start).toISOString(),
      late: 0, busy: 0, maxStartDelayMs: 0,
      planned: plannedStarts(stage), started: 0, missed: 0,
      completed: 0, failed: 0, peak: active.size, activity: []
    }
    stats.push(row)
    const interval = 60000 / stage.rate
    for (let tick = 0; tick < row.planned; tick++, index++) {
      const due = start + tick * interval
      await until(due)
      // A fractional due time can round up to the boundary on a whole-ms
      // clock. Never replay a missed short stage when a long interval ends.
      const end = start + stage.durationMs
      const roundingMs = tick > 0 && end - due < 1 ? 1 : 0
      const actual = now()
      if (actual >= Math.min(due + interval / 2, end + roundingMs)) {
        row.late++
        row.missed++
        continue
      }
      const delayMs = Math.round(actual - due)
      const turn = { startMs: Math.floor(origin + actual), requestMs: [] }
      const recordRequest = () => turn.requestMs.push(timestamp())
      let work
      try {
        work = tryStart({ stage: stage.name, index, recordRequest })
      } catch (error) {
        work = Promise.reject(error)
      }
      if (work === null) {
        row.busy++
        row.missed++
        continue
      }
      row.maxStartDelayMs = Math.max(row.maxStartDelayMs, delayMs)
      row.started++
      row.activity.push(turn)
      const task = Promise.resolve(work).then(
        () => {
          row.completed++
          turn.passed = true
        },
        () => {
          row.failed++
          turn.passed = false
        }
      ).finally(() => {
        turn.endMs = timestamp()
        active.delete(task)
      })
      active.add(task)
      row.peak = Math.max(row.peak, active.size)
    }
    start += stage.durationMs
    await until(start)
  }
  await Promise.all(active)
  return stats
}

export function thinkBounds(env = process.env) {
  const min = Number(env.LOAD_TEST_THINK_MIN_MS ?? 1000)
  const max = Number(env.LOAD_TEST_THINK_MAX_MS ?? 3000)
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 60000 || min > max) {
    throw new Error('LOAD_TEST_THINK_MIN_MS and LOAD_TEST_THINK_MAX_MS must be ordered integers from 0 to 60000')
  }
  return { min, max }
}

export function thinkTime(env = process.env) {
  const { min, max } = thinkBounds(env)
  return max === 0 ? Promise.resolve() : sleep(randomInt(min, max + 1))
}

export function writePlan(directory, stats) {
  const valid = stats.every(row => row.missed === 0)
  const rows = stats.map(row => `<tr><th>${row.name}</th><td>${row.scheduledAt}</td><td>${row.rate}</td><td>${row.durationMs / 1000}</td>
<td>${row.planned}</td><td>${row.started}</td><td>${row.missed}</td><td>${row.late}</td><td>${row.busy}</td><td>${row.maxStartDelayMs}</td>
<td>${row.completed}</td><td>${row.failed}</td><td>${row.peak}</td></tr>`).join('\n')
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Journey arrivals</title>
<style>body{font:16px system-ui;margin:2rem}table{border-collapse:collapse}td,th{padding:.6rem;text-align:right;border-bottom:1px solid #bbb}</style>
<h1>Journey arrivals</h1>
<p>${valid ? 'All planned journeys started. See the browser report for functional and timing results.' : 'Invalid load comparison. A busy pool or a late runner missed planned starts.'}</p>
<table><thead><tr><th>Stage</th><th>Scheduled UTC</th><th>Starts/min</th><th>Seconds</th><th>Planned</th><th>Started</th>
<th>Missed</th><th>Too late</th><th>Busy</th><th>Max start delay (ms)</th><th>Completed</th><th>Failed</th><th>Peak in flight</th></tr></thead>
<tbody>${rows}</tbody></table>
<p>Completions and failures count towards the stage when the journey started. Peak includes work still running from earlier stages.</p></html>`
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'arrival-plan.json'), JSON.stringify({ valid, stages: stats }, null, 2) + '\n')
  writeFileSync(join(directory, 'arrival-plan.html'), html)
}
