import assert from 'node:assert/strict'
import test from 'node:test'
import { browserContextMode, browserSession, runBrowserJourneys } from './browser-session.js'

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

test('a CSoC user keeps one page until an iteration fails and final cleanup closes it only once', async () => {
  const { browser, closed } = fixture()
  const session = browserSession(browser, { storageState: 'csoc' }, 'user')
  const pages = []
  for (const passed of [true, true, false]) {
    await session.visit(async page => {
      pages.push(page.id)
      return [{ passed: true }, { passed }]
    })
    assert.deepEqual(closed, passed ? [] : [1])
  }
  assert.deepEqual(pages, [1, 1, 1])
  await session.close()
  assert.deepEqual(closed, [1])
})

test('rejects an ambiguous workload', () => {
  assert.throws(() => browserContextMode('shared'), /LOAD_TEST_BROWSER_CONTEXT_MODE/)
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

test('CSoC report shows context mode and p95 first byte separately from page time', async t => {
  const { writeLoadTestIndex } = await import('./report-index.js')
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(tmpdir() + '/csoc-report-')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(dir + '/load-test-example.json', '{}')
  await writeFile(dir + '/index.html', '<body></body>')
  await writeLoadTestIndex(dir, dir, {
    runAt: new Date(), contextMode: 'user', concurrency: 1, iterationsPerUser: 2,
    orgId: 'example', userStartJitterMilliseconds: 0,
    users: [{ timings: [
      { step: 'home', elapsed: 600, ttfb: 41, passed: true },
      { step: 'home', elapsed: 800, ttfb: 92, passed: true },
      { step: 'invalid', elapsed: 10, ttfb: -1, dcl: -1, passed: true },
      { step: 'home', elapsed: 990, ttfb: 900, passed: false }
    ] }]
  })
  const html = await readFile(dir + '/index.html', 'utf8')
  assert.match(html, /browser context user/)
  assert.match(html, /P95 TTFB/)
  assert.match(html, /800 ms[\s\S]*41 ms[\s\S]*92 ms/)
  assert.doesNotMatch(html, /900 ms|-1 ms/)
  assert.match(html, /load-test-example.json" download/)
})

test('counts only application traffic for each visit and detaches on failure', async () => {
  const { EventEmitter } = await import('node:events')
  for (const prefix of ['', '/manage-recycling-obligations']) {
    const page = new EventEmitter()
    const baseURL = 'https://example.test' + prefix
    const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) }
    const session = browserSession(browser, { baseURL }, 'user')
    const send = (type, url) => page.emit('request', { url: () => url, resourceType: () => type })
    let count = 0
    await session.visit(async () => {
      send('document', baseURL + '/producer/123/obligations?year=2026')
      send('document', baseURL + '/producer/123/obligations')
      send('xhr', baseURL + '/cso/456/prns/selection')
      send('fetch', baseURL + '/producer/123/prns')
      send('image', baseURL + '/cso/logo')
      send('document', baseURL + '/sign-in')
      send('fetch', 'https://other.test/cso/456/prns')
      send('fetch', baseURL + '/assets/config')
      return []
    }, () => count++)
    assert.equal(count, 4)
    assert.equal(page.listenerCount('request'), 0)
    await assert.rejects(session.visit(async () => {
      send('document', baseURL + '/cso/456/prns')
      throw new Error('navigation failed')
    }, () => count++), /navigation failed/)
    assert.equal(count, 5)
    assert.equal(page.listenerCount('request'), 0)
  }
})

test('counts frontend visits before measured steps even when finding a note fails', async () => {
  const { EventEmitter } = await import('node:events')
  const { runJourney } = await import('./prn-journey-runner.js')
  const page = new EventEmitter()
  const baseURL = 'https://example.test'
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) }
  const session = browserSession(browser, { baseURL }, 'journey')
  let count = 0
  const rows = await session.visit(p => runJourney(p, {
    name: 'reject',
    setup() {
      p.emit('request', { resourceType: () => 'document', url: () => baseURL + '/cso/123/prns' })
      throw new Error('No matching note')
    },
    steps: []
  }, {}), () => count++)
  assert.equal(rows[0].step, 'setup')
  assert.equal(count, 1)
  assert.equal(page.listenerCount('request'), 0)
})
