import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { accountPaths, journeys, journeyForIteration } from './prn-obligations-steps.js'
import { measureStep } from './prn-journey-runner.js'
import { sessionChecks } from './prn-session-checks.js'

const base = 'https://test.invalid/manage-recycling-obligations'
process.env.EPR_BASE_URL = base
const list = journeys.find(journey => journey.name === 'prns-list')
const yearCsv = list.steps.find(step => step.name === 'obligations-csv-download')
const recordCsv = list.steps.find(step => step.name === 'prns-csv-download')
const ctx = { year: 2026, paths: accountPaths('cso', 'scheme') }

test('the obligations picker is separate from choosing a year to accept a note', async () => {
  const [picker, home] = journeys.find(journey => journey.name === 'manage-obligations').steps
  for (const role of ['producer', 'cso']) {
    const paths = accountPaths(role, 'org')
    const account = { paths, year: 2027 }
    let url
    let selected
    const page = {
      goto: target => { url = target },
      url: () => url,
      waitForURL: () => {},
      getByRole: (role, { name }) => ({
        check: () => { selected = name },
        click: () => {
          assert.equal(name, 'Continue')
          url = base + paths.obligationsHome(selected)
        }
      })
    }
    await picker.enter(page, account)
    assert.equal(url, base + '/' + role + '/org/obligations/choose-year')
    await home.enter(page, account)
    assert.equal(selected, '2027')
    assert.equal(paths.chooseYear('note', 2027), '/' + role + '/org/prns/note/choose-year?year=2027')
    page.url = () => base + paths.obligationsHome(2026)
    await assert.rejects(home.enter(page, account), /expected account and obligation year/)
  }
})

test('one download per user iteration, seven year exports and three records per ten', () => {
  for (const iterations of [1, 2, 5, 10]) {
    const selected = []
    for (let user = 1; user <= 10 / iterations; user++) {
      for (let iteration = 1; iteration <= iterations; iteration++) {
        const steps = journeyForIteration(list, user, iteration, iterations).steps
        assert.equal(steps.filter(step => step.download).length, 1)
        selected.push(steps.at(-1))
      }
    }
    assert.equal(selected.filter(step => step === yearCsv).length, 7)
    assert.equal(selected.filter(step => step === recordCsv).length, 3)
  }
})

const header = 'PRN or PERN number,PRN or PERN,Status,Issued by'
function csvPage({ status = 200, type = 'text/csv', year = 2026, body = header + '\r\n1,PRN,Accepted,Test' } = {}) {
  const page = {
    request: {
      get: async (url, options) => {
        assert.equal(options.maxRedirects, 0)
        page.url = url
        return {
          status: () => status,
          headers: () => ({ 'content-type': type, 'content-disposition': `attachment; filename="PRNDetail_${year}.csv"` }),
          body: async () => Buffer.from(body),
          dispose: () => { page.disposed = true }
        }
      }
    }
  }
  return page
}

test('each export uses the signed-in proxy path, expected columns and file year', async () => {
  const page = csvPage()
  assert.ok((await yearCsv.fetch(page, ctx)).bytes > 0)
  assert.equal(page.url, base + '/cso/scheme/obligations/prns.csv?year=2026')
  assert.ok(page.disposed)
  const record = csvPage({ year: 2025, body: header + ',Date issued,Obligation year\r\n1,PRN,Accepted,Test,2025,2025' })
  await recordCsv.fetch(record, { ...ctx, paths: accountPaths('producer', 'org') })
  assert.equal(record.url, base + '/producer/org/obligations/compliance-record/prns.csv')
})

test('empty-year pages are skipped and redirects, wrong years and malformed exports fail', async () => {
  const empty = year => ({
    type: 'text/html',
    body: `Download a list of all PRNs and PERNs. You have no PRNs or PERNs issued to your ${year} recycling obligations.`
  })
  const row = await measureStep(csvPage(empty(2026)), yearCsv, ctx)
  assert.match(row.skipped, /2026/)
  for (const invalid of [empty(2025), { status: 302 }, { status: 500 }, { type: 'text/html', body: 'Sign in' },
    { year: 2025 }, { body: header }, { body: header + ',Obligation year\n1' }, { body: 'wrong\nrow' }]) {
    const page = csvPage(invalid)
    assert.equal((await measureStep(page, yearCsv, ctx)).passed, false)
    assert.ok(page.disposed)
  }
})

test('cookies timing follows the final main document after saving preferences', async () => {
  const page = new EventEmitter()
  const main = {}
  function navigate(ms, frame = main) {
    page.emit('response', {
      status: () => 200,
      request: () => ({ isNavigationRequest: () => true, frame: () => frame, timing: () => ({ responseStart: ms }) })
    })
  }
  Object.assign(page, {
    mainFrame: () => main,
    goto: () => navigate(40),
    locator: () => ({ count: () => 1, check() {} }),
    waitForURL() {}, async waitForLoadState() {},
    getByRole: () => ({
      click() { navigate(700); navigate(15, {}) },
      first: () => ({ waitFor() {} })
    }),
    request: { get: () => ({ status: () => 302, headers: () => ({ location: '/signed-out' }), dispose() {} }) }
  })
  const browser = { newContext: () => ({ newPage: () => page, close() {} }) }
  const user = { index: 1, account: { type: 'dp' } }
  const [cookies] = await sessionChecks(browser, [user, { ...user, index: 2 }])
  assert.equal(cookies.passed, true, cookies.error)
  assert.equal(cookies.ttfb, 700)
})

test('session checks stop at redirects, use independent logins and report unexpected sign-in redirects', async () => {
  const requests = []
  const browser = {
    newContext: async ({ storageState }) => ({
      close: async () => {},
      newPage: async () => ({
        on() {}, off() {}, async waitForLoadState() {},
        goto(url) { requests.push([storageState, url]) },
        locator: () => ({ count: async () => 0 }),
        getByRole: () => ({ first: () => ({ waitFor: async () => {} }) }),
        request: {
          get: async (url, options) => {
            requests.push([storageState, url, options.maxRedirects])
            return { status: () => 302, headers: () => ({ location: '/Account/SignIn' }), dispose() {} }
          }
        }
      })
    })
  }
  const user = { account: { type: 'dp' }, index: 1, storageState: 'first' }
  for (const users of [[user], [user, { ...user, index: 2, storageState: 'second' }]]) {
    requests.length = 0
    const rows = await sessionChecks(browser, users, fresh => {
      assert.equal(users.length, 1)
      fresh.storageState = 'second'
    })
    assert.deepEqual(rows.map(row => row.passed), [true, false, true])
    assert.deepEqual(requests, [
      ['first', base + '/cookies'],
      ['first', base + '/sign-out', 0],
      ['second', base + '/clear-session', 0]
    ])
  }
})
