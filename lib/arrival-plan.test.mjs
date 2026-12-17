import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserPlan, arrivalPlan, plannedStarts, runPlan, thinkTime, writePlan } from './arrival-plan.mjs'

function clock() {
  let time = 0
  return {
    now: () => time,
    wait: async ms => { time += ms },
    advance: ms => { time += ms }
  }
}

test('plan defaults and explicit stages use the same start count, including partial intervals', () => {
  assert.deepEqual(arrivalPlan(40, 900000, {}), [{ name: 'stage-1', rate: 40, durationMs: 900000 }])
  assert.equal(plannedStarts(arrivalPlan(40, 900000, {})[0]), 600)
  const stages = arrivalPlan(null, null, { LOAD_TEST_STAGES: '5@60, 10.5@120,1@1' })
  assert.deepEqual(stages.map(plannedStarts), [5, 21, 1])
  for (const value of ['5@60,', '5', '0@60', '1@0', '601@60', '1@7200,1@1', '-1@5']) {
    assert.throws(() => arrivalPlan(5, 60000, { LOAD_TEST_STAGES: value }))
  }
  assert.throws(() => arrivalPlan(Number.MIN_VALUE, 1000, {}))
  assert.throws(() => arrivalPlan(NaN, 1000, {}))
  assert.throws(() => arrivalPlan(1, null, {}))
})

test('changes in runner overhead leave the planned start times and stage boundaries unchanged', async () => {
  for (const overhead of [0, 20, 100]) {
    const timer = clock()
    const starts = []
    const stages = arrivalPlan(null, null, { LOAD_TEST_STAGES: '60@2,120@2' })
    const stats = await runPlan(stages, async ({ index, stage }) => {
      starts.push([index, stage, timer.now()])
      timer.advance(overhead)
    }, timer)
    assert.deepEqual(starts, [
      [0, 'stage-1', 0], [1, 'stage-1', 1000], [2, 'stage-2', 2000],
      [3, 'stage-2', 2500], [4, 'stage-2', 3000], [5, 'stage-2', 3500]
    ])
    assert.equal(timer.now(), 4000)
    assert.deepEqual(stats.map(s => [s.completed, s.peak]), [[2, 1], [4, 1]])
  }
})

test('busy slots and timer stalls are counted and skipped, never retried in a burst', async () => {
  const timer = clock()
  const ticks = []
  const [row] = await runPlan(arrivalPlan(60, 5000, {}), ({ index }) => {
    ticks.push(index)
    if (index === 0) timer.advance(2800)
    return index === 3 ? null : Promise.resolve()
  }, timer)
  assert.deepEqual([row.late, row.busy], [2, 1])
  assert.deepEqual(ticks, [0, 3, 4])
  assert.deepEqual([row.planned, row.started, row.missed, row.completed], [5, 2, 3, 2])
})

test('work may outlive its stage and failures belong to the original stage', async () => {
  const timer = clock()
  const slow = Promise.withResolvers()
  const stages = arrivalPlan(null, null, { LOAD_TEST_STAGES: '60@1,120@1' })
  const stats = await runPlan(stages, ({ index }) => {
    if (index === 0) return slow.promise
    if (index === 1) return Promise.resolve()
    slow.reject(new Error('late failure'))
    throw new Error('early failure')
  }, timer)
  assert.deepEqual(stats.map(s => [s.started, s.failed, s.completed, s.peak]), [[1, 1, 0, 1], [2, 1, 1, 2]])
})

test('think time allows immediate smoke tests and rejects invalid bounds', async () => {
  await thinkTime({ LOAD_TEST_THINK_MIN_MS: '0', LOAD_TEST_THINK_MAX_MS: '0' })
  await thinkTime({ LOAD_TEST_THINK_MIN_MS: '1', LOAD_TEST_THINK_MAX_MS: '1' })
  for (const [min, max] of [[0, 60001], [-1, 20], [2, 1], ['oops', 2]]) {
    assert.throws(() => thinkTime({ LOAD_TEST_THINK_MIN_MS: min, LOAD_TEST_THINK_MAX_MS: max }))
  }
})

test('reports flag missed load independently of service outcomes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'arrival-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const valid of [true, false]) {
    const stats = await runPlan(arrivalPlan(60, 1000, {}), () => valid ? Promise.reject(new Error()) : null, clock())
    writePlan(dir, stats)
    const json = JSON.parse(readFileSync(join(dir, 'arrival-plan.json'), 'utf8'))
    assert.deepEqual(json, { valid, stages: stats })
    assert.equal(readFileSync(join(dir, 'arrival-plan.html'), 'utf8').includes('Invalid load comparison'), !valid)
  }
})

test('group members signal readiness and share the published start time', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'arrival-group-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { PROFILE: 'browser-load', LOAD_TEST_GROUP_BARRIER: dir }
  const times = []
  const plan = arrivalPlan(60, 100, {})
  const run = runPlan(plan, async () => times.push(['journey', Date.now()]), {
    env,
    onStart: async () => {
      await new Promise(resolve => setImmediate(resolve))
      times.push(['sample', Date.now()])
    }
  })
  assert.ok(existsSync(join(dir, 'browser-load.ready')))
  assert.deepEqual(times, [])
  const start = Date.now() + 150
  writeFileSync(join(dir, 'start'), String(start))
  const [row] = await run
  assert.equal(row.completed, 1)
  assert.deepEqual(times.map(([event]) => event), ['sample', 'journey'])
  assert.ok(times[0][1] >= start - 1)
  writeFileSync(join(dir, 'abort'), '')
  await assert.rejects(runPlan(plan, async () => {}, { env }), /cancelled/)
})

test('a late group member skips elapsed slots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'arrival-late-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { PROFILE: 'prn-obligations-browser-load', LOAD_TEST_GROUP_BARRIER: dir }
  writeFileSync(join(dir, 'start'), String(Date.now() - 5000))
  const [row] = await runPlan(arrivalPlan(60, 2000, {}), async () => {}, { env })
  assert.equal(row.missed, 2)
})

test('browser volume is independent of slot counts and legacy iterations', () => {
  const env = { LOAD_TEST_USER_COUNT: '500', LOAD_TEST_PRN_USER_ITERATIONS: '10' }
  assert.deepEqual(browserPlan('prn', env).map(plannedStarts), [75])
  assert.deepEqual(browserPlan('csoc', env).map(plannedStarts), [600])
  env.LOAD_TEST_STAGES = '2@60,4@120'
  env.LOAD_TEST_PRN_STAGES = '1@60,2@120'
  assert.deepEqual(browserPlan('csoc', env).map(plannedStarts), [2, 8])
  assert.deepEqual(browserPlan('prn', env).map(plannedStarts), [1, 4])
  assert.throws(() => browserPlan('csoc', { LOAD_TEST_THINK_MIN_MS: '4000' }))
})

test('a fractional rate ending on the boundary has no phantom missed start', async () => {
  const plan = arrivalPlan(null, null, { LOAD_TEST_STAGES: '1.1@1800' })
  const [stage] = await runPlan(plan, async () => {}, clock())
  assert.deepEqual([stage.planned, stage.started, stage.missed], [33, 33, 0])
})

test('a fractional start rounded to the next millisecond keeps its original stage', async () => {
  const plan = arrivalPlan(null, null, { LOAD_TEST_STAGES: '60.001@1,60@1' })
  const stats = await runPlan(plan, async () => {}, clock())
  assert.deepEqual(stats.map(s => [s.started, s.missed]), [[2, 0], [1, 0]])
})

test('a stall spanning a whole stage cannot replay its start in the next stage', async () => {
  const timer = clock()
  const plan = arrivalPlan(null, null, { LOAD_TEST_STAGES: '1@1,1@1,1@1' })
  const starts = []
  const stages = await runPlan(plan, async ({ index }) => {
    starts.push(index)
    if (!index) timer.advance(2000)
  }, timer)
  assert.deepEqual(starts, [0, 2])
  assert.deepEqual(stages.map(s => s.late), [0, 1, 0])
})

test('the four-user comparison schedules forty PRN starts', () => {
  const stages = browserPlan('prn', { LOAD_TEST_PRN_USER_COUNT: '4', LOAD_TEST_PRN_STAGES: '4@600' })
  assert.deepEqual(stages.map(plannedStarts), [40])
})

test('records actual occupied intervals and request times for started work only', async () => {
  const timer = clock()
  // Resolve pending jobs before the fake clock advances to the next tick.
  timer.wait = async ms => {
    await new Promise(resolve => setImmediate(resolve))
    timer.advance(ms)
  }
  const [row] = await runPlan(arrivalPlan(60, 3000, {}), ({ index, recordRequest }) => {
    if (index === 1) return null
    timer.advance(15)
    recordRequest()
    timer.advance(45)
    if (index === 2) throw new Error('failed')
    return Promise.resolve()
  }, timer)
  const start = Date.parse(row.scheduledAt)
  assert.deepEqual(row.activity, [
    { startMs: start, endMs: start + 60, requestMs: [start + 15], passed: true },
    { startMs: start + 2000, endMs: start + 2060, requestMs: [start + 2015], passed: false }
  ])
})
