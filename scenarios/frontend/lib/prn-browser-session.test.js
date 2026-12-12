import assert from 'node:assert/strict'
import test from 'node:test'
import { browserContextMode, runBrowserJourneys } from './prn-browser-session.js'

function fixture() {
  const closed = []
  let next = 0
  const browser = {
    async newContext({ storageState }) {
      const page = { id: ++next, storageState }
      return { newPage: async () => page, close: async () => closed.push(page.id) }
    }
  }
  return { browser, closed }
}

test('journey mode starts fresh and user mode isolates two users across iterations', async () => {
  for (const mode of ['journey', 'user']) {
    const { browser, closed } = fixture()
    const run = (storageState) => runBrowserJourneys(browser, { storageState }, mode, 2, ['list', 'accept'],
      async (page, journey, iteration) => [{ ...page, journey, iteration, passed: true }])
    const a = await run('a')
    const b = await run('b')
    assert.deepEqual(a.map(row => row.id), mode === 'user' ? [1, 1, 1, 1] : [1, 2, 3, 4])
    assert.ok(b.every(row => row.storageState === 'b' && row.id > a.at(-1).id))
    assert.deepEqual(b.map(row => [row.journey, row.iteration]), [['list', 1], ['accept', 1], ['list', 2], ['accept', 2]])
    assert.deepEqual(closed, mode === 'user' ? [1, 2] : [1, 2, 3, 4, 5, 6, 7, 8])
  }
})

test('failed journeys discard the page and exceptions still close the replacement', async () => {
  const { browser, closed } = fixture()
  await assert.rejects(runBrowserJourneys(browser, {}, 'user', 1, ['first', 'second'], async (page, journey) => {
    if (journey === 'first') return [{ passed: false }]
    assert.equal(page.id, 2)
    throw new Error('interrupted')
  }), /interrupted/)
  assert.deepEqual(closed, [1, 2])
})

test('rejects an ambiguous workload', () => {
  assert.throws(() => browserContextMode('shared'), /LOAD_TEST_PRN_CONTEXT_MODE/)
})

test('step and navigation percentiles use independent successful samples', async () => {
  const { summarise } = await import('../tests/prn-obligations-load-test.js')
  const [page, csv] = summarise([
    { step: 'home', passed: true, elapsed: 4500, ttfb: 100 },
    { step: 'home', passed: true, elapsed: 2500, ttfb: 400 },
    { step: 'home', passed: false, elapsed: 9000, ttfb: 6000 },
    { step: 'home', skipped: 'outside window', ttfb: 7000 },
    { step: 'download', passed: true, elapsed: 350, ttfb: null }
  ])
  assert.equal(page.p95, 4500)
  assert.equal(page.ttfbP95, 400)
  assert.equal(page.failed, 1)
  assert.equal(page.skipped, 1)
  assert.equal(csv.ttfbP95, null)
})
