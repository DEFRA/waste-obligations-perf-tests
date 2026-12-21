import assert from 'node:assert/strict'
import test from 'node:test'
import { compareTiming, compareWorkloads } from './browser-comparison.mjs'
import { render } from './browser-report-view.mjs'

const metric = (p95, count = 20) => ({ p95, count, accountType: 'dp', step: 'obligations-home' })

test('both relative and absolute thresholds are inclusive and apply in either direction', () => {
  for (const [before, now, expected] of [
    [500, 550, 'Regression'], [500, 450, 'Improvement'],
    [400, 500, 'Major regression'], [400, 300, 'Major improvement'],
    [100, 149, 'Stable'], [1000, 1099, 'Stable'], [1000, 1249, 'Regression'],
    [200, 299, 'Regression'], [0, 100, 'Insufficient data'], [100, undefined, 'Insufficient data']
  ]) assert.equal(compareTiming(metric(now), metric(before)).assessment, expected)
  for (const count of [0, 19, null]) {
    assert.equal(compareTiming(metric(800, count), metric(400)).assessment, 'Insufficient data')
    assert.equal(compareTiming(metric(800), metric(400, count)).assessment, 'Insufficient data')
  }
})

function run(...values) {
  const stages = values.map((p95, i) => ({
    rate: i === 1 ? 10 : 5, durationMs: 60000, planned: 20, completed: 20, failed: 0, missed: 0,
    waits: { pages: metric(p95) }, metrics: [metric(p95)]
  }))
  return { profile: 'prn', latency: 'higher', exports: [], workloads: [{ kind: 'PRN', result: 'PASS', stages }] }
}

test('ranks matched actions at the first highest rate by milliseconds with stable ties', () => {
  const now = run(900, 300, 1000)
  const old = run(100, 100, 100)
  const steps = (names, times) => names.map((step, i) => ({ ...metric(times[i]), step }))
  now.workloads[0].stages[1].metrics = steps(['b', 'a', 'c', 'new'], [300, 400, 50, 2500])
  old.workloads[0].stages[1].metrics = steps(['a', 'b', 'c', 'removed'], [200, 100, 500, 2500])
  const { actions } = compareWorkloads(now, old)
  assert.deepEqual(actions.map(a => [a.now.step, a.change.ms]), [['c', -450], ['a', 200], ['b', 200]])
  assert.ok(actions.every(a => a.peak === 1))
})

test('only counts consistent changes across at least two sufficiently sampled stages', () => {
  const now = run(50, 300, 300)
  const old = run(200, 200, 200)
  const activity = () => compareWorkloads(now, old).activities[0]
  assert.equal(activity().consistent, undefined)
  now.workloads[0].stages[0].waits.pages.count = 5
  assert.equal(activity().consistent, 'regression')
  assert.equal(activity().compared, 2)
  const html = render(now, old)
  assert.match(html, /-75%<small>20 → 5<\/small>/)
  assert.doesNotMatch(html, /Insufficient data/)
  delete old.workloads[0].stages[2].waits
  assert.equal(activity().consistent, undefined)
})

test('comparison is reproducible, includes TTFB and keeps one-off exports out of rankings', () => {
  const now = run(500)
  const old = run(300)
  now.workloads[0].stages[0].metrics[0].ttfbP95 = 305
  old.workloads[0].stages[0].metrics[0].ttfbP95 = 134
  now.exports.push({ notes: 6000, elapsed: 500 })
  old.exports.push({ notes: 6000, elapsed: 5000 })
  const html = render(now, old)
  assert.equal(html, render(structuredClone(now), structuredClone(old)))
  assert.match(html, /Largest regressions at peak load.*\+66\.7%.*\+171/)
  assert.match(html, /Pre-load CSV downloads.*-90%/)
  assert.doesNotMatch(html, /Largest improvements|NaN|Infinity/)
  assert.doesNotMatch(render(now), /Performance changes/)
})

test('withholds assessments for incompatible, failed and incomplete runs on either side', () => {
  for (const edit of [
    r => { r.latency = 'lower' }, r => { r.capacity = { cpuLimit: 4 } },
    r => { r.workloads[0].pool = 25 }, r => { r.missing = ['CSoC'] },
    r => { r.workloads[0].result = 'FAIL' }, r => { r.workloads[0].stages[0].missed = 1 },
    r => { r.workloads[0].stages[0].completed = 19 }, r => { r.workloads[0].stages[0].failed = 1 }
  ]) {
    const changed = run(500)
    edit(changed)
    for (const html of [render(changed, run(200)), render(run(200), changed)]) {
      assert.doesNotMatch(html, /Both runs passed|Major regression|Major improvement/)
    }
  }
})

test('keeps peak results visible and links collapsed rankings to the correct workload and stage', () => {
  const now = run(250, 650)
  const old = run(250, 400)
  for (const report of [now, old]) {
    const declarations = structuredClone(report.workloads[0])
    declarations.kind = 'CSoC'
    declarations.stages[1].metrics = [metric(report === now ? 200 : 500)]
    report.workloads.unshift(declarations)
  }
  const html = render(now, old)
  const summary = html.split('Performance changes</h2>')[1].split('</section>')[0]
  assert.match(summary.split('<details>')[0], /PRN and obligations pages<small>Stage 2/)
  assert.match(summary, /<details><summary>Largest regressions[^<]*<\/summary>.*href="#timing-1-1"/)
  assert.match(summary, /<details><summary>Largest improvements[^<]*<\/summary>.*href="#timing-0-1"/)
  assert.match(summary, /<details><summary>P95 change by stage<\/summary>/)
  assert.match(html, /id="timing-1-1">Recycling notes · Stage 2/)
  assert.match(html, /id="timing-0-1">Compliance declarations · Stage 2/)
  assert.doesNotMatch(html, /href="#(exports|throughput)"/)
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
    assert.equal(html.split('id="' + id + '"').length, 2, id)
  }
})

test('small peak and action samples show measurements without a verdict', () => {
  const now = run(500)
  const stage = now.workloads[0].stages[0]
  stage.metrics[0].count = stage.waits.pages.count = 5
  const html = render(now, run(250))
  assert.match(html, /20 → 5 samples/)
  assert.match(html, /Each run needs at least 20 samples/)
  assert.doesNotMatch(html, /Insufficient data|Major regression|Largest regressions|<small><\/small>/)
})
