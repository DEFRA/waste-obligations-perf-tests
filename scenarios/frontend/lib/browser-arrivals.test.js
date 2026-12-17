import test from 'node:test'
import assert from 'node:assert/strict'

import { browserDispatcher, browserRotation } from './browser-arrivals.js'
import { runJourney } from './prn-journey-runner.js'
import { pauseBetweenSteps, stageGates } from '../tests/csoc-load-test.js'
import { noteBudgets, summarise, turnFailure } from '../tests/prn-obligations-load-test.js'

const users = Array.from({ length: 40 }, (_, index) => ({
  index, account: { type: index < 10 ? 'dp' : 'cso' }
}))

test('every four scheduled starts include a producer and every slot gets one turn per cycle', async () => {
  const rotation = browserRotation(users)
  assert.equal(new Set(rotation).size, 40)
  for (let i = 0; i < 40; i += 4) {
    assert.deepEqual(rotation.slice(i, i + 4).map(user => user.account.type), ['cso', 'dp', 'cso', 'cso'])
  }
  const visits = []
  const dispatch = browserDispatcher(users, async (user, stage, iteration) => visits.push([user, iteration]))
  for (let index = 0; index < 75; index++) await dispatch({ index })
  assert.equal(visits.filter(([user]) => user.account.type === 'dp').length, 19)
  assert.deepEqual(visits[40], [visits[0][0], 2])
})

test('an occupied slot misses its start without borrowing another organisation or queuing work', async () => {
  const jobs = []
  const dispatch = browserDispatcher(users, async user => jobs.push(user))
  const first = dispatch({ index: 0 })
  assert.equal(dispatch({ index: 40 }), null)
  await first
  await dispatch({ index: 80 })
  assert.deepEqual(jobs, [jobs[0], jobs[0]])
})

test('think time falls between load steps and stage summaries keep timings separate', async () => {
  const events = []
  const steps = ['one', 'two'].map(name => ({ name, download: true, fetch: async () => { events.push(name) } }))
  await runJourney(null, { steps }, {}, async () => events.push('pause'))
  assert.deepEqual(events, ['one', 'pause', 'two'])
  const rows = [1, 2].map(stage => ({ stage, passed: true, elapsed: stage * 100 }))
  assert.deepEqual(summarise(rows).map(row => row.p95), [100, 200])
})

test('only scheduled users need notes, with shared pools budgeted once', () => {
  const slots = users.map((u, i) => ({ ...u, organisationId: i }))
  assert.deepEqual([...noteBudgets(slots, 1)], [[10, 4]])
  const budgets = noteBudgets(slots, 41)
  assert.equal(budgets.get(10), 8)
  assert.equal(budgets.get(0), 4)
  assert.deepEqual([...noteBudgets(users.map(u => ({ ...u, organisationId: u.account.type })), 75)],
    [['cso', 56 * 4], ['dp', 19 * 4]])
})

test('combined polling keeps its own pace while scheduled CSoC pauses', async () => {
  let count = 0
  const pause = () => { count++ }
  await pauseBetweenSteps('unsubmitted-journey', pause)
  assert.equal(count, 0)
  await pauseBetweenSteps('browser-load', pause)
  await pauseBetweenSteps('all', pause)
  assert.equal(count, 2)
})

test('CSoC journey thresholds use the sum of measured steps in each stage', () => {
  const timing = (stage, elapsed) => ({ stage, elapsed, journeyIndex: 1, passed: true })
  const users = [{ accountType: 'cso', timings: [
    timing('light', 100), timing('light', 200), timing('heavy', 210), timing('heavy', 200)
  ] }]
  const limits = { dp: 400, cso: 400 }
  assert.equal(stageGates(users, 'light', limits)[1].status, 'PASS')
  assert.equal(stageGates(users, 'heavy', limits)[1].status, 'FAIL')
})

test('a failed first login identifies the turn without serialising credentials', () => {
  const user = { index: 3, account: { type: 'cso', password: 'private' } }
  assert.deepEqual(turnFailure(user, 'stage-2', 7, 2, []), {
    stage: 'stage-2', start: 8, user: 3, accountType: 'cso', phase: 'authentication'
  })
})

test('a failed setup counts once and unreached steps are skipped', async () => {
  const rows = await runJourney({}, {
    name: 'test', setup() { throw new Error('unavailable') }, steps: [{ name: 'one' }, { name: 'two' }]
  })
  assert.deepEqual(summarise(rows).map(row => [row.failed, row.skipped]), [[1, 0], [0, 1], [0, 1]])
})

test('records dispatched CSV attempts once, including failures but excluding skipped downloads', async () => {
  const calls = []
  const dispatch = browserDispatcher(users, async (_, stage, iteration, index, recordRequest) => {
    const rows = await runJourney(null, { steps: [
      { download: true, skipWhen: () => 'not offered', fetch: async () => {} },
      { download: true, fetch: async () => {} },
      { download: true, fetch: async () => { throw new Error('failed') } }
    ] }, { recordRequest })
    assert.equal(rows[2].passed, false)
  })
  await dispatch({ index: 0, stage: 'one', recordRequest: () => calls.push(1) })
  assert.equal(calls.length, 2)
})
