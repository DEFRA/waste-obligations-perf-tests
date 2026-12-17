import assert from 'node:assert/strict'
import test from 'node:test'
import { readReports, reportRoot } from './cdp-report-session.mjs'

const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
const results = id => '/test-suites/test-results/perf-test/0.67.0/waste-obligations-perf-tests/' + id + '/index.html'

function session({ link = results, cancelled = false } = {}) {
  const events = []
  let id
  let url
  let signedIn = false
  const page = {
    url: () => url,
    async goto(target) {
      url = target
      if (target.includes('/runs/')) id = target.split('/').at(-1)
      else assert.ok(target.endsWith(results(id)))
      return { ok: () => true, status: () => signedIn ? 200 : 401 }
    },
    locator(selector) {
      return {
        first() { return this },
        async getAttribute() { return link(id) },
        async click() {
          assert.equal(selector, 'a[href="/login"]')
          events.push('sign-in')
          signedIn = true
        },
        async waitFor() {
          assert.equal(selector, 'iframe[src="' + reportRoot(id) + 'index.html"]')
          if (cancelled) throw new Error('closed')
          events.push('ready ' + id)
        }
      }
    },
    request: {
      async get(target, options) {
        assert.equal(signedIn, true)
        assert.equal(options.maxRedirects, 0)
        assert.equal(target, reportRoot(id) + 'index.html')
        events.push('read ' + id)
        return { status: () => 200, body: async () => Buffer.from(id), dispose: async () => events.push('disposed') }
      }
    }
  }
  const launch = async () => ({ newPage: async () => page, close: async () => events.push('closed') })
  return { launch, events }
}

test('one sign-in loads each run before the portal switches report access', async () => {
  const { launch, events } = session()
  const data = await readReports(ids, async (id, request) => (await request(reportRoot(id) + 'index.html')).text(), launch)
  assert.deepEqual(data, ids)
  assert.deepEqual(events, ['sign-in', ...ids.flatMap(id => ['ready ' + id, 'read ' + id, 'disposed']), 'closed'])
})

test('missing results, incorrect links and cancelled sign-in stop before download and close Chromium', async () => {
  for (const [options, reason] of [
    [{ link: () => null }, /No results link/],
    [{ link: () => results(ids[1]) }, /Unexpected CDP/],
    [{ link: id => 'https://example.org' + results(id) }, /Expected a CDP/],
    [{ cancelled: true }, /Check CDP sign-in/]
  ]) {
    const { launch, events } = session(options)
    await assert.rejects(readReports(ids, () => assert.fail('unexpected download'), launch), reason)
    assert.equal(events.at(-1), 'closed')
  }
})

test('a failed download closes the session before starting another run', async () => {
  const { launch, events } = session()
  await assert.rejects(readReports(ids, async () => { throw new Error('missing timing file') }, launch), /missing timing file/)
  assert.deepEqual(events, ['sign-in', 'ready ' + ids[0], 'closed'])
})
