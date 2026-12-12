import test from 'node:test'
import assert from 'node:assert/strict'

import { browserDispatcher, browserRotation } from './browser-arrivals.js'
import { runJourney } from './prn-journey-runner.js'
import { summarise } from '../tests/prn-obligations-load-test.js'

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
