import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { compareUrls, generate, loadRun, summarise } from './browser-report.mjs'
import { traceFields } from './cdp-trace.mjs'
import { render } from './browser-report-view.mjs'

const stage = { name: 'one', rate: 4, durationMs: 60000, planned: 4, completed: 4, missed: 0, failed: 0, peak: 2 }
const metric = { stage: 'one', accountType: 'dp', step: 'home', status: 'PASS', p95: 123, threshold: 3000, count: 4 }
const prn = {
  meta: { stages: [stage], result: 'PASS', users: 4, directProducerUsers: 1, prnLatency: 'lower',
    exports: [{ notes: 6000, elapsed: 3456, status: 'FAIL', organisation: 'private' }] },
  summary: [metric, { ...metric, step: 'prns-csv-download', p95: 4500, threshold: 10000 },
    { ...metric, stage: 'session', step: 'session-secret' }], rows: [{ email: 'private' }]
}
const csoc = { stages: [stage], result: 'PASS', gates: [{ ...metric, step: undefined }] }
function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'browser-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function save(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data))
}

test('reads grouped, standalone and archived outputs and excludes private details and session checks', t => {
  const root = directory(t)
  save(join(root, 'group/browser-load/load-test/load-test-now.json'), csoc)
  save(join(root, 'group/prn-obligations-browser-load/prn-obligations-load/load-test-results.json'), prn)
  save(join(root, 'runner-capacity.json'), { profile: 'group', cpuLimit: 8 })
  const run = loadRun(root)
  assert.equal(run.workloads.length, 2)
  assert.equal(run.capacity.cpuLimit, 8)
  assert.doesNotMatch(JSON.stringify(run), /private|session-secret/)
  const html = render(run)
  for (const value of ['8 of 8', '4,500', '3,456', 'FAIL', 'lower']) assert.ok(html.includes(value))
  const partial = directory(t)
  save(join(partial, 'group/browser-load/load-test/load-test-now.json'), csoc)
  mkdirSync(join(partial, 'group/prn-obligations-browser-load'))
  assert.match(render(loadRun(partial)), /Incomplete group/)
  const single = directory(t)
  save(join(single, 'frontend/load-test/load-test-now.json'), csoc)
  assert.equal(loadRun(single).workloads[0].kind, 'CSoC')
  save(join(single, 'frontend/load-test/load-test-older.json'), csoc)
  assert.throws(() => loadRun(single), /Expected one/)
})

test('compares downloaded summaries by stage, account and step even when order changes', t => {
  const root = directory(t)
  save(join(root, 'prn.json'), prn)
  generate(root, root)
  const next = structuredClone(prn)
  next.summary[0].p95 += 17
  next.summary.reverse()
  save(join(root, 'prn.json'), next)
  const output = join(root, 'new')
  generate(root, output)
  generate(join(output, 'browser-summary.json'), output, join(root, 'browser-summary.json'))
  const html = readFileSync(join(output, 'browser-report.html'), 'utf8')
  assert.match(html, /\+17/)
  assert.match(html, /Previous<\/th>/)
})

test('flags different conditions and hides deltas', () => {
  const run = summarise({ prn })
  const experiment = structuredClone(run)
  experiment.latency = 'higher'
  experiment.exports[0].elapsed += 81
  const html = render(experiment, run)
  assert.match(html, /Simulated delay for recycling notes changed from lower to higher/)
  assert.match(html, /\+81/)
  for (const change of [r => { r.workloads[0].pool++ },
    r => { r.workloads[0].stages[0].rate++ }, r => { r.workloads[0].think = [500, 750] }]) {
    const other = structuredClone(run)
    change(other)
    const html = render(run, other)
    assert.match(html, /Timing changes hidden/)
    assert.doesNotMatch(html.split('</main>')[0], /Previous<\/th>/)
  }
})

test('shows failed and missed journeys, escapes text and rejects unsupported results', t => {
  const run = summarise({ csoc: { ...csoc, result: 'FAIL', stages: [{ ...stage, missed: 1, failed: 2, completed: 3 }] },
    runner: { profile: '<script>bad()</script>' } })
  const html = render(run)
  assert.match(html, /3 of 4<\/td><td>1<\/td>/)
  assert.match(html, /<td>2<\/td><td>&lt;script&gt;/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>/)
  const root = directory(t)
  assert.throws(() => loadRun(root), /No browser/)
  assert.throws(() => summarise({ prn: {} }), /Missing browser/)
  save(join(root, 'bad.json'), { version: 2 })
  assert.throws(() => generate(join(root, 'bad.json'), root), /version 1/)
})

test('failed group preparation produces a diagnostic without a reusable baseline', t => {
  const root = directory(t)
  mkdirSync(join(root, 'group'))
  writeFileSync(join(root, 'group/index.html'), '<p>Browser preparation failed. No group load was released.</p><li>browser-load — Skipped</li>')
  generate(root, root)
  const html = readFileSync(join(root, 'browser-report.html'), 'utf8')
  assert.match(html, /No group load was released/)
  assert.doesNotMatch(html, /Compare with baseline/)
  assert.throws(() => readFileSync(join(root, 'browser-summary.json')), { code: 'ENOENT' })
})

test('compares matched steps, flags changed gates and shows which group settings differ', () => {
  const base = summarise({ prn, csoc })
  const next = structuredClone(base)
  const timing = next.workloads[1].stages[0].metrics[0]
  Object.assign(timing, { p95: 246, threshold: 200, status: 'FAIL', count: 3 })
  const html = render(next, base).split('</main>')[0]
  assert.match(html, /<aside class="failure"><strong>New run failed<\/strong><br>Timing check failed/)
  assert.match(html, /Recycling notes · Stage 1 · Direct producers · home<br>P95 246 ms · Target 200 ms · 3 samples/)
  assert.match(html, /Newly failed checks · 1. Changed targets · 1. Smaller samples · 1/)
  assert.match(html, /3<small>was 4<\/small>.*123<\/td><td><strong>246<\/strong>.*\+123<\/span>.*200<small>was 3,000/)
  assert.doesNotMatch(html, /\+100%/)
  next.members = ['browser-load', 'k6', 'prn-obligations-browser-load']
  const blocked = render(next, base).split('</main>')[0]
  assert.match(blocked, /Different group members/)
  assert.doesNotMatch(blocked, /Previous<\/th>/)
})

const host = 'https://portal.cdp-int.defra.cloud/test-suites/'
const suite = 'waste-obligations-perf-tests'
const currentId = '11111111-1111-4111-8111-111111111111'
const priorId = '22222222-2222-4222-8222-222222222222'
const currentUrl = host + suite + '/runs/' + currentId
const priorUrl = host + 'test-results/perf-test/1.2.3/' + suite + '/' + priorId + '/index.html'

test('CDP comparison discovers group timings and reproduces the HTML from two saved summaries', async t => {
  const output = directory(t)
  const fetched = []
  const request = async (url, options) => {
    assert.equal(options.redirect, 'manual')
    const current = url.includes(currentId)
    const root = 'https://cdp-test-reports.management.cdp-int.defra.cloud/perf-test/' + suite + '/' + (current ? currentId : priorId) + '/'
    assert.ok(url.startsWith(root))
    const path = url.slice(root.length)
    fetched.push(path)
    const data = structuredClone(prn)
    if (current) data.summary[0].p95 += 17
    const files = {
      'index.html': 'PROFILE=group',
      'group/index.html': '<li><a href="browser-load/index.html">browser-load</a> — Pass</li>' +
        '<li><a href="prn-obligations-browser-load/index.html">prn-obligations-browser-load</a> — Pass</li>',
      'runner-capacity.json': { profile: 'group', cpuLimit: 4 },
      'group/browser-load/index.html': '<a href="load-test/load-test-2001-01-01T00-00-00-000Z.json">Download</a>',
      'group/browser-load/load-test/load-test-2001-01-01T00-00-00-000Z.json': current
        ? { ...csoc, result: 'FAIL', stages: [{ ...stage, completed: 3, failed: 1 }],
            slots: [{ accountType: 'cso', journeys: [{ stage: 'one', journeyFailed: true,
              timings: [{ step: 'cso-success', passed: false, error: 'Timeout 30000ms exceeded. private' }] }] }] }
        : { ...csoc, result: 'FAIL', gates: [{ ...metric, step: undefined, count: 1, status: 'FAIL', p95: 3588 }] },
      'group/prn-obligations-browser-load/prn-obligations-load/load-test-results.json': data
    }
    assert.ok(Object.hasOwn(files, path))
    return path.endsWith('.json') ? Response.json(files[path]) : new Response(files[path])
  }
  const change = 'Frontend capacity doubled'
  const path = await compareUrls(currentUrl + '?tab=logs', priorUrl, output, request, change)
  assert.equal(fetched.length, 12)
  const html = readFileSync(path, 'utf8')
  assert.match(html, /Previous run failed.*Timing check failed.*Direct producers.*P95 3,588 ms · Target 3,000 ms · 1 sample/)
  assert.match(html, /New run failed.*Journey failed.*Compliance schemes · View submission confirmation.*Timed out after 30 seconds/)
  assert.doesNotMatch(html, /404|Timeout 30000ms/)
  assert.match(html.split('</main>')[0], /\+17/)
  assert.doesNotMatch(html, /private|session-secret/)
  assert.ok(html.includes('<a href="' + currentUrl + '">New (CDP)</a>'))
  assert.ok(html.includes('<a href="' + host + suite + '/runs/' + priorId + '">Previous (CDP)</a>'))
  assert.doesNotMatch(html, /tab=logs/)
  assert.match(html, /<h2>What changed<\/h2><p>Frontend capacity doubled<\/p>/)
  const replay = directory(t)
  generate(join(output, 'browser-summary.json'), replay, join(output, 'baseline-summary.json'), change)
  assert.equal(readFileSync(join(replay, 'browser-report.html'), 'utf8'), html)
})

test('accepts a published summary or a standalone PRN report', async t => {
  const output = directory(t)
  const request = async url => {
    if (url.endsWith('/index.html')) return new Response(url.includes(currentId)
      ? '<a href="browser-summary.json">Summary</a>' : 'PROFILE=prn-obligations-browser-load')
    const runner = { profile: 'prn-obligations-browser-load' }
    if (url.endsWith('/browser-summary.json')) return Response.json(summarise({ prn, runner }))
    if (url.endsWith('/runner-capacity.json')) return Response.json(runner)
    assert.ok(url.endsWith('/frontend/prn-obligations-load/load-test-results.json'))
    return Response.json(prn)
  }
  const path = await compareUrls(currentUrl, priorUrl, output, request)
  assert.match(readFileSync(path, 'utf8').split('</main>')[0], /Recorded load settings match/)
})

test('rejects invalid URLs before fetching and fails closed on missing or ambiguous data', async t => {
  const dir = directory(t)
  const unused = () => assert.fail('unexpected request')
  await assert.rejects(compareUrls(currentUrl, currentUrl + '/', dir, unused), /different CDP runs/)
  await assert.rejects(compareUrls(currentUrl, priorUrl.replace('portal.cdp-int.defra.cloud', 'example.org'), dir, unused), /Expected a CDP/)
  await assert.rejects(compareUrls(currentUrl, priorUrl, dir, () => new Response('', { status: 404 })), /HTTP 404/)
  await assert.rejects(compareUrls(currentUrl, priorUrl, dir, () => new Response('', { status: 302 })), /HTTP 302/)
  await assert.rejects(compareUrls(currentUrl, priorUrl, dir, () => new Response('PROFILE=group Browser preparation failed')), /preparation failed/)
  await assert.rejects(compareUrls(currentUrl, priorUrl, dir, url => url.endsWith('.json')
    ? Response.json({}) : new Response('PROFILE=browser-load <a href="load-test/load-test-1.json"><a href="load-test/load-test-2.json">')), /one timestamped/)
  assert.throws(() => readFileSync(join(dir, 'browser-report.html')), { code: 'ENOENT' })
})

test('pools successful observations, counts tasks once and preserves the page breakdown', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    stage: 'one', user: 'private-' + (i % 4), iteration: 1, accountType: i % 4 ? 'cso' : 'dp',
    passed: true, step: 'obligations-home', elapsed: i + 1
  }))
  rows.push({ ...rows[0], elapsed: 5000, step: 'prns-csv-download' },
    { ...rows[0], elapsed: 8000, skipped: true }, { ...rows[0], elapsed: 9000, passed: false },
    { ...rows[0], elapsed: 10000, stage: 'session' })
  const run = summarise({ prn: { ...prn, rows, summary: [{ ...metric, step: 'obligations-home', p50: 10, ttfbP95: 8 }, prn.summary[1]] } })
  const s = run.workloads[0].stages[0]
  assert.deepEqual(s.mix, { dp: 1, cso: 3 })
  assert.deepEqual(s.waits.pages, { count: 20, p95: 19, limit: 3000 })
  assert.deepEqual(s.waits.downloads, { count: 1, p95: 5000, limit: 10000 })
  const html = render(run, run).split('</main>')[0]
  assert.match(html, /View recycling obligations/)
  const list = html.split('Timings and sample counts by stage</summary>')[1].split('</details>')[0]
  assert.match(list, /Direct producers.*View recycling obligations<\/td><td>4<\/td><td>123<\/td><td><strong>123<\/strong>/)
  assert.doesNotMatch(list, /<details|<button|data-order/)
  assert.doesNotMatch(html, /private|→/)
})

test('declaration totals exclude failed journeys and pauses, pages retain their own measurements', () => {
  const timings = [{ step: 'cso-about', elapsed: 200, ttfb: 100, passed: true },
    { step: 'cso-view', elapsed: 500, ttfb: 300, passed: true }]
  const journeys = [{ stage: 'one', timings }, { stage: 'one', timings, journeyFailed: true },
    { stage: 'one', timings: [{ ...timings[0], passed: false }] }]
  const run = summarise({ csoc: { ...csoc, slots: [{ accountType: 'cso', journeys }] } })
  const s = run.workloads[0].stages[0]
  assert.deepEqual(s.waits.declarations, { count: 1, p95: 700, limit: 3000 })
  assert.equal(s.mix, undefined)
  assert.equal(s.pages[0].ttfbP95, 100)
  assert.equal(s.pages[1].p50, 500)
  const old = structuredClone(run)
  delete old.workloads[0].stages[0].pages
  delete old.workloads[0].stages[0].waits
  assert.match(render(old), /Combined timings are unavailable/)
  assert.match(render(run, old), /Unmatched actions · 2/)
})

test('only combines rates for simultaneous stages and selects the busiest stage by rate', () => {
  const run = summarise({ csoc, prn })
  for (const w of run.workloads) {
    w.stages[0].scheduledAt = '2026-01-01T10:00:00Z'
    w.stages.push({ ...w.stages[0], rate: 2, scheduledAt: '2026-01-01T10:01:00Z' })
  }
  const html = render(run).split('</main>')[0]
  assert.match(html, /Peak load · Stage 1/)
  assert.match(html, /<\/i>8<\/td>/)
  run.workloads[1].stages[1].scheduledAt = '2026-01-01T10:01:00.001Z'
  assert.match(render(run).split('</main>')[0], /<\/i>8<\/td>/)
  run.workloads[1].stages[1].scheduledAt = '2026-01-01T10:01:00.002Z'
  assert.doesNotMatch(render(run).split('</main>')[0], /scheduled equal numbers|<\/i>8<\/td>/)
})

test('flags missing fixed checks, changes in completion and unmatched timings without invented deltas', () => {
  const previous = summarise({ prn })
  const run = structuredClone(previous)
  run.exports = []
  const current = run.workloads[0].stages[0]
  current.completed = 3
  current.missed = 1
  current.metrics.pop()
  const html = render(run, previous).split('</main>')[0]
  assert.match(html, /Missing download checks for 6,000 notes/)
  assert.match(html, /Previous.*4 of 4/)
  assert.match(html, /Unmatched actions · 1/)
  assert.match(html, /Missing/)
  assert.doesNotMatch(html, /NaN|Infinity|undefined/)
})

test('the HTML is a static two-run comparison without scripts or file controls', () => {
  const previous = summarise({ prn })
  const current = structuredClone(previous)
  const before = previous.workloads[0].stages[0]
  const after = current.workloads[0].stages[0]
  before.waits.pages = { count: 4, p95: 905, limit: 3000 }
  after.waits.pages = { count: 4, p95: 977, limit: 3000 }
  const html = render(current, previous)
  assert.match(html, /Browser performance comparison/)
  assert.match(html, /<th>Previous<\/th><th>New<\/th>/)
  assert.doesNotMatch(html, /\bcurrent\b|<aside class="failure">/i)
  assert.match(html, /PRN and obligations pages.*905.*977.*\+72/)
  assert.doesNotMatch(html, /<script|<button|<input|<nav|<form|Compare another|Save a copy|Explore the results/i)
})

test('CLI displays escaped comparison context above the runs without changing reusable data', t => {
  const root = directory(t)
  const current = join(root, 'current.json')
  const previous = join(root, 'previous.json')
  const output = join(root, 'report')
  const data = summarise({ prn })
  save(current, data)
  save(previous, data)
  const cli = fileURLToPath(new URL('./browser-report.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [cli, current, output, previous, ...args], { encoding: 'utf8' })
  const report = () => readFileSync(join(output, 'browser-report.html'), 'utf8')
  assert.equal(run('--change', 'CPU & RAM <script> https://example.org').status, 0)
  assert.match(report(), /<div class="change"><h2>What changed<\/h2><p>CPU &amp; RAM &lt;script&gt; https:\/\/example.org/)
  assert.ok(report().indexOf('What changed') < report().indexOf('<table>'))
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'browser-summary.json'), 'utf8')), JSON.parse(JSON.stringify(data)))
  assert.equal(run().status, 0)
  assert.doesNotMatch(report(), /What changed|example.org/)
  assert.equal(run('--change', '  ').status, 1)
  assert.equal(run('--change').status, 1)
})

test('trace links require a validated response ID and stay with the correct run and action', () => {
  const traceId = '1234567890abcdef1234567890abcdef'
  const second = '12345678-90ab-cdef-1234-567890abcdef'
  const invalid = 'private" onclick="bad'
  const failure = { step: 'cso-success', passed: false, traceId, httpStatus: 404, traceTime: Date.parse('2026-01-01T13:30:00Z') }
  const input = { csoc: { ...csoc, result: 'FAIL', stages: [{ ...stage, failed: 1, durationMs: 7200000, scheduledAt: '2026-01-01T12:00:00Z' }],
    slots: [{ accountType: 'cso', journeys: [{ stage: 'one', journeyFailed: true, timings: [failure] }] }] }, prn }
  const previous = summarise({ ...input, prn: { ...prn, meta: { ...prn.meta,
    exports: [{ ...prn.meta.exports[0], traceId: second, httpStatus: 503 }] } } })
  failure.traceId = invalid
  const next = summarise(input)
  assert.doesNotMatch(JSON.stringify(next), /traceId|httpStatus|private/)
  const html = render(next, previous)
  assert.ok(html.includes('HTTP 404<br><a target="_blank" rel="noopener noreferrer"'))
  const href = html.match(/href="([^"]+)">View logs<\/a>/)[1].replaceAll('&#39;', "'").replaceAll('&amp;', '&')
  const url = new URL(href)
  assert.equal(url.origin + url.pathname, 'https://logs.perf-test.cdp-int.defra.cloud/_dashboards/app/data-explorer/discover/')
  assert.ok(url.hash.startsWith('#/?'))
  const state = new URLSearchParams(url.hash.slice(3))
  assert.match(state.get('_a'), /indexPattern:e55f3890-5d4a-11ee-8f40-670c9b0b8093,view:discover/)
  assert.match(state.get('_g'), /time:\(from:'2026-01-01T12:30:00.000Z',to:'2026-01-01T14:30:00.000Z'\)/)
  assert.equal(state.get('_q'), `(filters:!(),query:(language:kuery,query:'trace.id: "${traceId}"'))`)
  for (const id of [traceId, second]) {
    assert.ok(html.includes('<summary>Trace ID</summary><code>' + id + '</code>'))
    assert.ok(!html.includes('>Trace ' + id + '</a>'))
  }
  assert.ok(html.includes('2026-01-01T12:30:00.000Z'))
  assert.ok(html.includes('2026-01-01T14:30:00.000Z'))
  assert.doesNotMatch(html.split('New run failed')[1].split('</aside>')[0], /Trace |HTTP 404/)
  assert.doesNotMatch(render(next), /logs\.perf-test|Trace |private|HTTP 404/)
  next.workloads[0].stages[0].traces = [{ traceId: invalid }]
  assert.doesNotMatch(render(next), /logs\.perf-test|private/)
})

test('identifies a recycling note P95 breach even when every journey completed', () => {
  const input = structuredClone(prn)
  const check = input.summary[1]
  Object.assign(check, { accountType: 'cso', step: 'obligations-csv-download', failed: 0 })
  const previous = summarise({ prn: input })
  input.meta.result = 'FAIL'
  Object.assign(check, { p95: 10500, status: 'FAIL (P95)' })
  const current = summarise({ prn: input })
  const html = render(current, previous)
  assert.match(html, /New run failed.*Timing check failed.*Recycling notes · Stage 1 · Compliance schemes · Download notes for the year.*P95 10,500 ms · Target 10,000 ms · 4 samples/)
  assert.match(html, /Newly failed checks · 1/)
  assert.ok(html.includes('<strong class="failure">FAIL (P95)</strong>'))
  assert.doesNotMatch(html, /Workload failure|Journey failed/)
  assert.match(render(previous, current), /Previous run failed.*Timing check failed/)
})

test('keeps CSV timing cells numeric and groups valid traces below them by run and file', () => {
  const file = { ...prn.meta.exports[0], accountType: 'cso', year: 2026, traceId: 'a'.repeat(32) }
  const report = exports => summarise({ prn: { ...prn, meta: { ...prn.meta, exports } } })
  const previous = report([file, { ...file, notes: 500, traceId: 'b'.repeat(32) }])
  const current = report([{ ...file, elapsed: 4100, traceId: 'c'.repeat(32) }])
  const section = render(current, previous).split('<h2>Pre-load CSV downloads</h2>')[1].split('</section>')[0]
  const [timings, traces] = section.split('<details class="download-traces">')
  assert.match(timings, /<td>3,456<\/td><td><strong>4,100<\/strong><\/td>/)
  assert.doesNotMatch(timings, /View logs|Trace ID|<details|logs\.perf-test/)
  assert.match(traces, /^<summary>Download traces \(3\)<\/summary>/)
  const rows = traces.split('<tbody>')[1].split('</tbody>')[0].split('</tr>')
  for (const [index, run, notes, time, id] of [
    [0, 'Previous', '6,000', '3,456', 'a'], [1, 'New', '6,000', '4,100', 'c'], [2, 'Previous', '500', '3,456', 'b']
  ]) {
    assert.ok(rows[index].includes([run, 'Compliance schemes', '2026', notes, time].join('</td><td>')))
    assert.ok(rows[index].includes(id.repeat(32)))
  }
  assert.doesNotMatch(render(report([{ ...file, traceId: 'invalid' }])), /Download traces|View logs/)
})

test('multiple failed recycling note requests keep separate links and exclude skipped rows', () => {
  const rows = ['1', '2', '3'].map((v, i) => ({ stage: 'one', accountType: 'dp', step: 'home',
    passed: false, skipped: i === 2, traceId: v.repeat(32) }))
  const result = summarise({ prn: { ...prn, rows, meta: { ...prn.meta, stages: [{ ...stage, failed: 2 }] } } })
  const html = render(result)
  assert.match(html, /Failed requests \(2\)/)
  for (const r of rows) assert.equal(html.includes(r.traceId), !r.skipped)
})

test('trace metadata accepts only HTTP statuses and timestamps safe for the search window', () => {
  const traceId = 'a'.repeat(32)
  const boundary = 8640000000000000 - 3600000
  for (const [httpStatus, traceTime] of [[100, 1], [599, boundary - 1]]) {
    const fields = { traceId, httpStatus, traceTime }
    assert.deepEqual(traceFields(fields), fields)
  }
  for (const [httpStatus, traceTime] of [[99, 0], [600, boundary], [200.5, 1.5], ['404', '1']]) {
    assert.deepEqual(traceFields({ traceId, httpStatus, traceTime }), { traceId })
  }
})

function measured(offset, durationMs, activity, rate = 1) {
  const completed = activity.filter(turn => turn.passed).length
  return { ...stage, scheduledAt: new Date(offset).toISOString(), durationMs, rate,
    started: activity.length, planned: activity.length, completed, failed: activity.length - completed, activity }
}
const turn = (startMs, endMs, requestMs, passed = true) => ({ startMs, endMs, requestMs, passed })
function group(declarations, notes) {
  return summarise({ csoc: { ...csoc, stages: declarations }, prn: { ...prn, meta: { ...prn.meta, stages: notes } } })
}

test('combines actual overlap, carries journeys across stages and excludes the drain', () => {
  const result = group([
    measured(0, 1000, [turn(0, 1500, [0, 1000]), turn(0, 500, [1], false)]),
    measured(1000, 1000, [turn(1500, 2200, [1999, 2000])])
  ], [
    measured(0, 1000, [turn(500, 1000, [510]), turn(500, 800, [])]),
    { ...measured(1000, 1000, []), planned: 1, missed: 1 }
  ])
  assert.deepEqual(result.throughput, [
    { start: 0, end: 1000, requests: 3, completed: 1, peak: 3, average: 2.3, perSecond: 3, perMinute: 60 },
    { start: 1000, end: 2000, requests: 2, completed: 2, peak: 1, average: 1, perSecond: 2, perMinute: 120 }
  ])
  assert.doesNotMatch(JSON.stringify(result), /requestMs|startMs|endMs/)
})

test('splits different profile schedules at each boundary and preserves absolute event times', () => {
  const result = group([measured(0, 1000, [turn(0, 500, [])], 8), measured(1000, 1000, [], 12)],
    [measured(1, 1500, [turn(500, 1600, [1000])], 10)])
  assert.deepEqual(result.throughput.map(p => [p.start, p.end, p.peak, p.requests]),
    [[0, 1000, 1, 0], [1000, 1500, 1, 1], [1500, 2000, 1, 0]])
  assert.match(render(result), /1–1.5 sec<\/td><td>New<\/td><td>22</)
})

test('omits incomplete activity instead of estimating from planned demand', () => {
  const good = measured(0, 1000, [turn(0, 900, [400])])
  for (const bad of [stage, { ...good, activity: [] }, { ...good, scheduledAt: new Date(5).toISOString() },
    { ...good, activity: [turn(0, 500, [501])] }, { ...good, activity: [turn(0, 900, [], false)] }]) {
    assert.equal(group([good], [bad]).throughput, undefined)
  }
  const older = group([stage], [stage])
  assert.doesNotMatch(render(older, older), /Throughput and concurrency/)
  assert.match(render(group([good], [good]), older), /Previous run has no complete activity record/)
})

test('adapts to extra stages and larger pools without pairing different workloads', () => {
  const stages = Array.from({ length: 5 }, (_, i) => measured(i * 60000, 60000, [], 10 + i))
  const current = group(stages, stages)
  const previous = group(stages.slice(0, 3), stages.slice(0, 3))
  assert.match(render(current, previous), /Stage 5<\/td><td>New<\/td><td>28</)
  assert.doesNotMatch(render(current, previous), /busiest period/)
  const larger = structuredClone(current)
  larger.workloads[1].pool = 500
  assert.doesNotMatch(render(larger, current), /busiest period/)
})

test('two CDP URLs produce a replayable comparison of measured activity', async t => {
  const output = directory(t)
  const request = url => {
    if (url.endsWith('/index.html')) return new Response('PROFILE=prn-obligations-browser-load')
    if (url.endsWith('/runner-capacity.json')) return Response.json({ profile: 'prn-obligations-browser-load' })
    const activity = [turn(0, 500, url.includes(currentId) ? [0, 300] : [0])]
    return Response.json({ ...prn, meta: { ...prn.meta, stages: [measured(0, 1000, activity)] } })
  }
  const path = await compareUrls(currentUrl, priorUrl, output, request)
  const html = readFileSync(path, 'utf8')
  assert.match(html, /2 requests per second<\/strong> compared with 1/)
  const replay = directory(t)
  generate(join(output, 'browser-summary.json'), replay, join(output, 'baseline-summary.json'))
  assert.equal(readFileSync(join(replay, 'browser-report.html'), 'utf8'), html)
})
