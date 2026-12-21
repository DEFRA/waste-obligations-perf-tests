import { compareTiming, compareWorkloads, comparisonWarning, major, match, minimumSamples, moderate, peakIndex, percentage } from './browser-comparison.mjs'
import { traceFields } from './cdp-trace.mjs'

const css = `
*{box-sizing:border-box}body{max-width:850px;margin:auto;padding:32px 20px;color:#152e42;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
a{color:#145980;text-underline-offset:3px}header{color:#475e70;font-size:12px;font-weight:750;letter-spacing:.12em;text-transform:uppercase}
h1,h2,h3,p{margin:0}h1{font-size:clamp(25px,4vw,34px);line-height:1.2;letter-spacing:-.035em;margin:8px 0}
h2{font-size:22px;letter-spacing:-.02em}h3{font-size:16px}p,small{color:#475e70}p{margin:5px 0 12px}
.comparison h3{color:#134e72}.comparison td:first-child{min-width:155px}.comparison small{font-size:12px}
.comparison td small,#exports td small{display:block;margin-top:3px}
.comparison details{margin:0;border-bottom:1px solid #dae4e8;padding:11px 0}
.comparison details:last-child{border:0}.comparison .scroll{margin-bottom:10px}
.links{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:14px;font-size:14px}
:target{scroll-margin-top:14px}.timings h3:target{background:#e8f3fa}
.peak-label{display:none}
@media(max-width:600px){
.peak-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.peak-table table,.peak-table tbody{display:block}
.peak-table tr{display:grid;grid-template-columns:repeat(3,1fr);border-bottom:1px solid #cedde1;padding:8px 0}
.peak-table td{border:0;text-align:left;padding:4px 0;font-size:14px}
.peak-table td:first-child,.peak-table td:last-child{grid-column:1/-1}
.peak-label{display:block;font-size:12px;color:#475e70}
}.comparison p{font-size:14px}
section{margin-top:22px;padding-top:18px;border-top:1px solid #cedde1}
.change{background:#e8f3fa;border-left:4px solid #17628d;padding:12px 16px;margin:16px 0 20px;overflow-wrap:anywhere}
.change h2{font-size:16px;letter-spacing:normal;color:#134e72}.change p{color:#19374b;margin:8px 0 0;white-space:pre-line}
aside{border-left:4px solid #cf8005;background:#fff5dd;margin:16px 0;padding:12px 16px}aside p:last-child{margin-bottom:0}
.failure{color:#921d25}aside.failure{background:#fff0f0;border-color:#bc3039}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:right;padding:8px;border-bottom:1px solid #dae4e8;white-space:nowrap}
th{color:#465f70;background:#f2f7f8;font-size:13px}th:first-child,td:first-child{text-align:left;white-space:normal}
summary{cursor:pointer;color:#145980;font-weight:650}
details h3{margin-top:16px}.timings td,.timings th{font-size:13px;padding:5px 7px}
.timings th[scope=rowgroup]{text-align:left;background:white;color:#00685e;padding-top:12px}
.timings small{display:block;font-size:11px}.timings .up,.timings .down{font-weight:650}
.up{color:#993e14}.down{color:#00695f}i{float:left;margin-top:5px;width:55%;background:#e0efef;height:10px;border-radius:3px;margin-right:10px}
b{display:block;background:#00766f;height:100%;border-radius:3px}
h2+.scroll,h3+.scroll,summary+.scroll,main>.scroll{margin-top:12px}
main>h2,.scroll+h3,.scroll+p:has(strong){margin-top:24px}
section>details:first-child{margin-top:0}summary+p,h2+p{margin-top:8px}
details{margin:16px 0}details:last-child{margin-bottom:0}
.trace{display:block;font-size:12px;white-space:normal}
.trace details{margin:2px 0 0}.trace summary{white-space:nowrap;font-weight:400}
.trace code{display:block;width:8ch;overflow-wrap:anywhere;user-select:all;text-align:left}td .trace code{margin-left:auto;width:18ch}
.download-traces{font-size:13px;margin-top:10px}.download-traces>summary{font-weight:500}
@media(max-width:600px){body{padding:18px 10px}th,td{padding:6px;font-size:12px}i{width:35%}.timings td:first-child{min-width:145px}}
@media print{table,aside{break-inside:avoid}*{print-color-adjust:exact}}
`
function reportView() {
  const esc = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
  const num = value => Number.isFinite(value) ? value.toLocaleString('en-GB', { maximumFractionDigits: Math.abs(value) < 1 ? 3 : 2 }) : '—'
  const date = run => esc(run.workloads[0].stages[0].scheduledAt?.replace('T', ' ').slice(0, 19))
  const sum = (stages, field) => stages.reduce((total, s) => total + s[field], 0)
  const row = cells => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>'
  function table(headers, rows) {
    return '<div class="scroll"><table><thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('') +
      '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>'
  }

  function settings(run) {
    return {
      profile: run.profile, year: run.year,
      workloads: run.workloads.map(w => w.kind),
      'group members': run.members ?? (run.profile === 'group' ? run.workloads.map(w => w.kind === 'CSoC' ? 'browser-load' : 'prn-obligations-browser-load').sort() : undefined),
      'account pools': run.workloads.map(w => [w.pool, w.producers]),
      'browser settings': run.workloads.map(w => [w.context, w.think]),
      schedule: run.workloads.map(w => w.stages.map(s => [s.rate, s.durationMs, s.planned]))
    }
  }

  function delta(now, before) {
    if (![now, before].every(Number.isFinite)) return '—'
    const diff = now - before
    return '<span class="' + (diff > 0 ? 'up' : diff < 0 ? 'down' : '') + '">' +
      (diff > 0 ? '+' : '') + num(diff) + '</span>'
  }

  const labels = {
    'obligations-choose-year': 'Choose an obligations year',
    'obligations-home': 'View recycling obligations',
    'obligations-material': 'View obligations by material',
    'obligations-compliance-record': 'View the compliance record',
    'obligations-future-year': 'View a future year',
    'prns-list': 'View recycling notes',
    'prns-list-filter': 'Filter recycling notes',
    'prns-list-sort': 'Sort recycling notes',
    'obligations-csv-download': 'Download notes for the year',
    'prns-csv-download': 'Download notes from the list',
    'prn-choose-year': 'Choose a year to accept notes',
    'prn-awaiting-acceptance': 'View notes awaiting acceptance',
    'prn-confirm-accept': 'Confirm acceptance',
    'prn-accepted-confirmation': 'View acceptance confirmation',
    'prn-confirm-reject': 'Confirm rejection',
    'prn-rejected-confirmation': 'View rejection confirmation',
    'prns-check-selection': 'Check selected notes',
    'prns-accepted-selection': 'View confirmation for selected notes',
    about: 'Read about the declaration', submission: 'Submit the declaration',
    success: 'View submission confirmation', view: 'View the declaration'
  }
  const title = w => w.kind === 'PRN' ? 'Recycling notes' : 'Compliance declarations'
  const account = type => type === 'dp' ? 'Direct producers' : type === 'cso' ? 'Compliance schemes' : esc(type)
  const pair = (before, now, compare) => compare ? [before, '<strong>' + now + '</strong>'] : [now]
  const headings = compare => compare ? ['Previous', 'New'] : ['New']
  const details = (heading, body) => '<details><summary>' + heading + '</summary>' + body + '</details>'
  const failedCheck = status => status === 'FAIL' || status === 'FAIL (P95)'
  const statusLabel = status => status === 'SLOW' ? '<strong style="color:#824600">SLOW</strong>' : failedCheck(status) ? '<strong class="failure">' + esc(status) + '</strong>' : esc(status)

  function actionName(m) {
    const step = m.step?.replace(/^(direct-producer|cso)-/, '')
    return step ? esc(Object.hasOwn(labels, step) ? labels[step] : step) : 'Whole declaration'
  }

  function timingRow({ now, before }, compare, showSkipped, assess) {
    const change = assess && now && before ? compareTiming(now, before) : undefined
    const difference = change
      ? timingDelta(now.p95, before.p95) + '<small>' + assessment(change) + '</small>'
      : delta(now?.p95, before?.p95)
    const name = actionName(now ?? before)
    const value = field => num(now?.[field]) + (Number.isFinite(before?.[field]) && before[field] !== now?.[field]
      ? '<small>was ' + num(before[field]) + '</small>' : '')
    return row([name, value('count'), ...pair(num(before?.p95), num(now?.p95), compare),
      ...(compare ? [difference, delta(now?.ttfbP95, before?.ttfbP95)] : []), value('threshold'),
      ...(showSkipped ? [value('skipped')] : []), now ? statusLabel(now.status) : 'Missing'])
  }

  const timingId = (workload, stage) => 'timing-' + workload + '-' + stage

  function breakdown(w, prior, assess, workloadIndex) {
    const sections = w.stages.map((s, i) => {
      const pairs = match(s, prior?.stages[i])
      const showSkipped = pairs.some(({ now, before }) => now?.skipped || before?.skipped)
      const headers = ['Action', 'Samples', ...headings(prior), ...(prior ? ['Change', 'TTFB change'] : []),
        'Target', ...(showSkipped ? ['Skipped'] : []), 'Result']
      const types = new Set(pairs.map(p => (p.now ?? p.before).accountType))
      const rows = [...types].map(type => [
        '<tr><th scope="rowgroup" colspan="' + headers.length + '">' + account(type) + '</th></tr>',
        ...pairs.filter(p => (p.now ?? p.before).accountType === type).map(p => timingRow(p, prior, showSkipped, assess))
      ].join('')).join('</tbody><tbody>')
      return '<h3 id="' + timingId(workloadIndex, i) + '">' + title(w) + ' · Stage ' + (i + 1) + ' · ' + num(s.rate) +
        (s.rate === 1 ? ' start' : ' starts') + ' per minute</h3>' + table(headers, [rows])
    })
    return sections.join('')
  }

  function traceLink(record, start) {
    const { traceId, httpStatus, traceTime } = traceFields(record)
    if (!traceId) return ''
    const time = traceTime ?? Date.parse(start)
    const range = Number.isFinite(time)
      ? "from:'" + new Date(time - 3600000).toISOString() + "',to:'" + new Date(time + 3600000).toISOString() + "'"
      : 'from:now-7d,to:now'
    // Use Discover directly so a saved search cannot restrict the trace to one service.
    const url = 'https://logs.perf-test.cdp-int.defra.cloud/_dashboards/app/data-explorer/discover/#/' +
      '?_a=(discover:(columns:!(message,log.level,trace.id,service.name),sort:!(%27@timestamp%27,desc)),' +
      'metadata:(indexPattern:e55f3890-5d4a-11ee-8f40-670c9b0b8093,view:discover))' +
      '&_g=(filters:!(),refreshInterval:(pause:!t,value:0),time:(' + range + '))' +
      "&_q=(filters:!(),query:(language:kuery,query:'trace.id%3A%20%22" + traceId + "%22'))"
    return '<div class="trace">' + (httpStatus ? 'HTTP ' + httpStatus + '<br>' : '') +
      '<a target="_blank" rel="noopener noreferrer" href="' + esc(url) + '">View logs</a>' +
      '<details><summary>Trace ID</summary><code>' + traceId + '</code></details></div>'
  }

  function failureTraces(stage) {
    const links = (stage.traces ?? []).flatMap(t => {
      const link = traceLink(t, stage.scheduledAt)
      return link ? [account(t.accountType) + ' · ' + actionName(t) + '<br>' + link] : []
    })
    if (!links.length) return ''
    if (links.length === 1 && stage.failed === 1 && stage.traces[0].step === stage.firstFailure?.step &&
        stage.traces[0].accountType === stage.firstFailure?.accountType) return '<br>' + traceLink(stage.traces[0], stage.scheduledAt)
    return details('Failed requests (' + num(links.length) + ')', links.join('<br>'))
  }

  function fixedChecks(run, previous) {
    const checks = run.exports
    const prior = previous?.exports
    const traces = []
    function addTrace(x, source, label) {
      const link = traceLink(x, source?.workloads[0].stages[0].scheduledAt)
      if (link) traces.push(row([label, account(x.accountType), esc(x.year ?? '—'), num(x.notes), num(x.elapsed), link]))
    }
    const id = x => JSON.stringify([x.accountType, x.year, x.notes])
    const old = new Map(prior?.map(x => [id(x), x]))
    const rows = checks.map(x => {
      const before = old.get(id(x))
      old.delete(id(x))
      if (before) addTrace(before, previous, 'Previous')
      addTrace(x, run, 'New')
      return row([account(x.accountType), num(x.notes), num(x.rows), ...pair(num(before?.elapsed), num(x.elapsed), prior),
        ...(prior ? [timingDelta(x.elapsed, before?.elapsed)] : []), num(x.limit), statusLabel(x.status)])
    })
    for (const x of old.values()) {
      addTrace(x, previous, 'Previous')
      rows.push(row([account(x.accountType), num(x.notes), '—', num(x.elapsed), '—', '—', '—', 'Missing']))
    }
    const traceTable = traces.length
      ? '<details class="download-traces"><summary>Download traces (' + num(traces.length) + ')</summary>' +
        table(['Run', 'Account', 'Year', 'Notes', 'Time (ms)', 'Request'], traces) + '</details>'
      : ''
    if (!rows.length) return ''
    return '<section id="exports"><h2>Pre-load CSV downloads</h2><p>One sample per file size. Timings in milliseconds. A slow download here does not fail the staged workload.</p>' +
      table(['Account', 'Notes', 'File rows', ...headings(prior), ...(prior ? ['Change'] : []), 'Target', 'Result'], rows) + traceTable + '</section>'
  }

  function together(workloads) {
    // The two browser processes can record the same release one millisecond apart.
    const first = workloads[0].stages
    return workloads.slice(1).every(w => w.stages.length === first.length && w.stages.every((s, i) => {
      const other = first[i]
      return s.durationMs === other.durationMs && s.rate === other.rate && s.planned === other.planned &&
        Math.abs(Date.parse(s.scheduledAt) - Date.parse(other.scheduledAt)) <= 1
    }))
  }

  const activities = { pages: 'PRN and obligations pages', declarations: 'Compliance declaration', downloads: 'PRN downloads' }
  function percent(value) {
    if (!Number.isFinite(value)) return '—'
    const rounded = Math.sign(value) * Math.round(Math.abs(value) * 10) / 10
    return (rounded > 0 ? '+' : '') + num(rounded) + '%'
  }

  function timingDelta(now, before) {
    const pct = percentage(now, before)
    return delta(now, before) + (pct === undefined ? '' : '<small>' + percent(pct) + '</small>')
  }

  function assessment(change) {
    const colour = change.direction === 'regression' ? 'up' : change.direction === 'improvement' ? 'down' : ''
    return '<strong class="' + colour + '">' + change.assessment + '</strong>'
  }

  function performanceChanges(run, previous, warning) {
    if (!previous) return ''
    const heading = '<section class="comparison"><h2>Performance changes</h2>'
    if (warning) return heading + '<p>Assessment withheld. ' + warning + '</p></section>'
    const { activities: groups, actions } = compareWorkloads(run, previous)
    const samples = change => change.samples.map(num).join(' → ')
    const timings = (now, before) => [
      num(before?.p95), num(now?.p95), timingDelta(now?.p95, before?.p95)
    ]
    const name = (label, peak, change) => label + '<small>Stage ' + num(peak + 1) + ' · ' + samples(change) + ' samples</small>'
    const columns = ['Previous', 'New', 'Change']
    const peakRows = groups.map(({ name: activity, peak, changes, now, before }) => {
      const change = changes[peak]
      const values = timings(now, before).map((value, i) =>
        '<span class="peak-label" aria-hidden="true">' + columns[i] + '</span>' + value)
      return row([name(activities[activity], peak, change), ...values, assessment(change)])
    })
    const ranked = (direction, label) => {
      const selected = actions.filter(a => a.change.direction === direction)
      if (!selected.length) return ''
      const rows = selected.slice(0, 5).map(({ now, before, peak, change, workloadIndex }) => row([
        name('<a href="#' + timingId(workloadIndex, peak) + '">' + actionName(now) + '</a> · ' + account(now.accountType), peak, change),
        ...timings(now, before), delta(now.ttfbP95, before.ttfbP95), assessment(change)
      ]))
      return details(label + ' (' + num(rows.length) + (selected.length > rows.length ? ' of ' + num(selected.length) : '') + ')',
        '<p>Ordered by absolute P95 change in milliseconds. TTFB is time to first byte. Select an action to see its stage timings.</p>' +
        table(['Action', ...columns, 'TTFB change', 'Assessment'], rows))
    }
    const stageCount = Math.max(0, ...groups.map(g => g.changes.length))
    const stages = Array.from({ length: stageCount }, (_, i) => i)
    const stageRows = groups.map(({ name, changes, consistent, compared }) => row([
      activities[name] + (consistent ? '<small>Consistent ' + consistent + ' across ' + num(compared) + ' comparable stages</small>' : ''),
      ...stages.map(i => {
        const c = changes[i]
        if (!c) return '—'
        return percent(c.percent) + '<small>' + samples(c) + (c.insufficient ? '<br>Insufficient data' : '') + '</small>'
      })
    ]))
    const slower = actions.filter(a => a.change.direction === 'regression').length
    const summary = actions.length
      ? 'At peak load, ' + num(actions.length) + ' actions met the change thresholds (' + num(slower) + ' slower, ' + num(actions.length - slower) + ' faster).'
      : 'No matched actions met the change thresholds.'
    return heading + '<p>Both runs passed. ' + summary + '</p>' +
      '<h3>Peak load by activity</h3><p>P95 in milliseconds at each workload’s highest start rate. Samples show previous → new.</p>' +
      (peakRows.length ? '<div class="peak-table">' + table(['Activity', ...columns, 'Assessment'], peakRows) + '</div>' : '<p>Activity timings unavailable.</p>') +
      ranked('regression', 'Largest regressions at peak load') + ranked('improvement', 'Largest improvements at peak load') +
      (stageCount > 1 ? details('P95 change by stage',
        '<p>Samples show previous → new. Assessments need at least ' + minimumSamples + ' samples in each run.</p>' +
        table(['Activity', ...stages.map(i => 'Stage ' + (i + 1))], stageRows)) : '') +
      details('How changes are classified', '<p>Each run needs at least ' + minimumSamples + ' samples. Improvement or regression requires both ' + moderate.percent + '% and ' + moderate.ms +
        ' ms. Major changes require both ' + major.percent + '% and ' + major.ms +
        ' ms. Smaller changes are stable. Consistent changes meet the thresholds in the same direction in every comparable stage (at least two). These labels do not affect test results.</p>') +
      '</section>'
  }

  function demand(workloads, previous) {
    const stages = workloads[0].stages
    const index = peakIndex(stages)
    const peak = stages[index].rate
    const waits = []
    const allStages = []
    const stageHeaders = ['Activity', ...stages.map((_, i) => 'Stage ' + (i + 1))]
    for (const [i, w] of workloads.entries()) {
      for (const [name, label] of Object.entries(activities)) {
        const current = w.stages[index].waits?.[name]
        const before = previous?.[i].stages[index].waits?.[name]
        if (!current?.count && !before?.count) continue
        waits.push(row([label, ...pair(num(before?.p95), num(current?.p95), previous),
          ...(previous ? [delta(current?.p95, before?.p95)] : []), num(current?.limit)]))
        if (previous) allStages.push(row([label + ' · previous', ...previous[i].stages.map(s => num(s.waits?.[name]?.p95))]))
        allStages.push(row([label + (previous ? ' · new' : ''), ...w.stages.map(s => num(s.waits?.[name]?.p95))]))
      }
    }
    const rows = stages.map((s, i) => {
      const group = workloads.map(w => w.stages[i])
      return row([String(i + 1), num(s.durationMs / 60000) + ' min',
        '<i><b style="width:' + (peak > 0 ? 100 * s.rate / peak : 0) + '%"></b></i>' + num(sum(group, 'rate')),
        num(sum(group, 'completed')) + ' of ' + num(sum(group, 'planned'))])
    })
    return '<section><h2>Peak load · Stage ' + (index + 1) + '</h2>' +
      '<p>95th percentile (P95) in milliseconds, excluding pauses. Positive changes indicate slower responses.</p>' +
      (waits.length ? table(['Activity', ...headings(previous), ...(previous ? ['Change'] : []), 'Target'], waits) +
        '<p><small>Timings combine account types. Pass or fail is assessed separately for each account type and PRN action.</small></p>' +
        details('P95 by stage (ms)', table(stageHeaders, allStages))
        : '<p>Combined timings are unavailable.</p>') +
      '</section><section><h2>Load profile</h2>' +
      '<p>' + workloads.map(w => title(w) + ' · ' + (Number.isFinite(w.used) ? num(w.used) + ' of ' + num(w.pool) + ' accounts used' : num(w.pool) + ' accounts available')).join('<br>') +
      (workloads.length > 1 ? '<br>Equal start rates for both workloads.' : '') + '</p>' +
      table(['Stage', 'Duration', 'Starts per minute', 'Completed'], rows) + '</section>'
  }

  function participants(w) {
    const split = Number.isFinite(w.producers) && Number.isFinite(w.pool)
      ? ' (' + num(w.producers) + ' direct producers and ' + num(w.pool - w.producers) + ' compliance schemes)' : ''
    return '<p><strong>' + title(w) + '</strong> · ' + num(w.pool) + ' accounts available' + split +
      '.</p>' +
      table(['Stage', 'Direct producer tasks', 'Scheme tasks', 'Peak active tasks', 'Missed', 'Failed'],
        w.stages.map((s, i) => row([String(i + 1), num(s.mix?.dp), num(s.mix?.cso), num(s.peak), num(s.missed), num(s.failed)])))
  }

  function failureNotice(run, label) {
  const reasons = []
  for (const w of run.workloads) {
    const start = reasons.length
    w.stages.forEach((s, i) => {
      const location = title(w) + ' · Stage ' + (i + 1)
      const failure = s.firstFailure
      if (s.failed || failure) {
        const detail = failure ? ' · ' + account(failure.accountType) + ' · ' + actionName(failure) : ''
        const timeout = failure?.timeoutMs ? '<br>Timed out after ' + num(failure.timeoutMs / 1000) + ' seconds.' : ''
        reasons.push((s.failed > 1 ? num(s.failed) + ' journeys failed' : 'Journey failed') +
          '<br>' + location + detail + timeout + failureTraces(s))
      }
      if (s.missed) reasons.push('Missed starts · ' + num(s.missed) + '<br>' + location)
      for (const m of s.metrics) {
        if (!failedCheck(m.status) || (m.failed && !(m.p95 > m.threshold))) continue
        reasons.push('Timing check failed<br>' + location + ' · ' + account(m.accountType) +
          (m.step ? ' · ' + actionName(m) : '') + '<br>P95 ' + num(m.p95) +
          ' ms · Target ' + num(m.threshold) + ' ms · ' + num(m.count) + (m.count === 1 ? ' sample' : ' samples'))
      }
    })
    if (w.result === 'FAIL' && start === reasons.length) reasons.push('Workload failure · ' + title(w))
  }
  if (!reasons.length) return ''
  return '<aside class="failure"><strong>' + label + ' run failed</strong><br>' +
    reasons.join('<br>') + '</aside>'
}

function findings(run, previous) {
    const pairs = run.workloads.flatMap((w, i) => w.stages.flatMap((s, j) =>
      match(s, previous?.workloads[i].stages[j]).map(pair => ({ ...pair, workload: title(w), stage: j + 1 }))))
    const failed = pairs.filter(p => failedCheck(p.now?.status))
    const skipped = pairs.filter(p => p.now?.status === 'SKIPPED' || p.now?.skipped > 0)
    let warning = ''
  if (skipped.length) warning += '<aside>Checks with skipped actions · ' + num(skipped.length) + '</aside>'
    let comparison = ''
    if (previous) {
      const matched = pairs.filter(p => p.now && p.before)
      comparison = '<p>Newly failed checks · ' + num(failed.filter(p => p.before?.status === 'PASS').length) +
        '. Changed targets · ' + num(matched.filter(p => p.now.threshold !== p.before.threshold).length) +
        '. Smaller samples · ' + num(matched.filter(p => p.now.count < p.before.count).length) +
        '. Unmatched actions · ' + num(pairs.length - matched.length) + '.</p>'
    }
    return { warning, comparison }
  }

  function throughputSection(run, baseline, matched) {
    const available = result => !result?.missing?.length && Array.isArray(result?.throughput) &&
      result.throughput.length && result.throughput.every(p => p && [p.start, p.end, p.perSecond,
        p.perMinute, p.average, p.peak].every(n => Number.isFinite(n) && n >= 0))
    if (!available(run) && !available(baseline)) return ''
    const runs = [['Previous', baseline], ['New', run]].filter(([, result]) => available(result))
    const headers = ['Period', 'Run', 'Starts / min', 'Requests / sec', 'Completed / min', 'Average active', 'Peak active']
    const label = (result, period, i) => result.workloads.every(w => w.stages.length === result.throughput.length)
      ? 'Stage ' + (i + 1)
      : num(period.start / 1000) + '–' + num(period.end / 1000) + ' sec'
    function scheduled(result, period) {
      return result.workloads.reduce((total, workload) => {
        let end = 0
        const stage = workload.stages.find(s => {
          end += s.durationMs
          return end > period.start
        })
        return total + (stage?.rate ?? 0)
      }, 0)
    }
    const line = (name, result, p, i) => row([label(result, p, i), name, num(scheduled(result, p)), num(p.perSecond),
      num(p.perMinute), num(p.average), num(p.peak)])
    const paired = matched && runs.length === 2 && run.throughput.length === baseline.throughput.length &&
      run.throughput.every((p, i) => p.start === baseline.throughput[i].start && p.end === baseline.throughput[i].end)
    const rows = paired
      ? run.throughput.flatMap((p, i) => runs.map(([name, result]) => line(name, result, result.throughput[i], i)))
      : runs.flatMap(([name, result]) => result.throughput.map((p, i) => line(name, result, p, i)))
    let note = ''
    if (baseline && runs.length === 1) note = '<p>' + (available(run) ? 'Previous' : 'New') +
      ' run has no complete activity record.</p>'
    if (paired) {
      const peak = run.throughput.reduce((best, p, i, all) => p.perSecond > all[best].perSecond ? i : best, 0)
      const now = run.throughput[peak]
      const before = baseline.throughput[peak]
      note = '<p>During the new run’s busiest period (' + label(run, now, peak) + '), the browser sent <strong>' +
        num(now.perSecond) + ' requests per second</strong> compared with ' + num(before.perSecond) +
        ' previously. Active journeys peaked at <strong>' + num(now.peak) + '</strong> compared with ' + num(before.peak) + ' previously.</p>'
    }
    return '<section id="throughput"><h2>Throughput and concurrency</h2>' + note + table(headers, rows) +
      '<p><small>Starts are scheduled journeys. Requests count browser calls to frontend routes during journeys, excluding sign-in. ' +
      'Completions count journeys that finished successfully in that period, even if they started earlier. ' +
      'Active journeys include pauses and cleanup. Overlapping profiles are counted together. ' +
      'Work after the final stage is excluded.</small></p></section>'
  }

  function runSummary(run, baseline) {
    const runs = baseline ? [['Previous', baseline], ['New', run]] : [['New', run]]
    return table(['Run', 'Load start (UTC)', 'Completed', 'Missed', 'Failed', 'Profile'], runs.map(([label, result]) => {
      const stages = result.workloads.flatMap(w => w.stages)
      const id = result.cdpRunId
      const link = typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
        ? '<a href="https://portal.cdp-int.defra.cloud/test-suites/waste-obligations-perf-tests/runs/' + id + '">' + label + ' (CDP)</a>'
        : label
      return row([link, date(result), num(sum(stages, 'completed')) + ' of ' + num(sum(stages, 'planned')),
        num(sum(stages, 'missed')), num(sum(stages, 'failed')), esc(result.profile)])
    }))
  }

  return function draw(run, baseline, change) {
    if (run.preparationFailed) return '<h1>Browser preparation failed</h1><p>No group load was released.</p>'
    const current = settings(run)
    const prior = baseline && settings(baseline)
    const changes = prior ? Object.keys(current).filter(k => JSON.stringify(current[k]) !== JSON.stringify(prior[k])) : []
    const incomplete = run.missing?.length || baseline?.missing?.length
    const previous = changes.length || incomplete ? undefined : baseline
    const warning = previous && comparisonWarning(run, previous)
    const checks = findings(run, previous)
    const missingFiles = previous?.exports.filter(x => !run.exports.some(y =>
      y.accountType === x.accountType && y.year === x.year && y.notes === x.notes))
    const cap = run.capacity
    const combined = together(run.workloads) && (!previous || together(previous.workloads))
    const throughput = throughputSection(run, baseline, previous)
    const exports = fixedChecks(run, previous)
    const links = [
      throughput && '<a href="#throughput">Throughput</a>',
      exports && '<a href="#exports">Pre-load CSV downloads</a>',
      '<a href="#timings">Detailed timings</a>',
      '<a href="#settings">Test settings</a>'
    ].filter(Boolean)
    return `<header id="top">Waste obligations</header>
      <h1>Browser performance comparison</h1>
      ${change ? '<div class="change"><h2>What changed</h2><p>' + esc(change) + '</p></div>' : ''}
      ${runSummary(run, baseline)}
      ${incomplete ? '<aside>Incomplete group. Missing results for ' + esc([...(run.missing ?? []), ...(baseline?.missing ?? [])].join(', ')) + '.</aside>' : ''}
      ${changes.length ? '<aside>Timing changes hidden. Different ' + changes.join(', ') + '.</aside>' : ''}
      ${previous && run.latency !== previous.latency ? '<aside>Simulated delay for recycling notes changed from ' + esc(previous.latency) + ' to ' + esc(run.latency) + '.</aside>' : ''}
      ${baseline ? failureNotice(baseline, 'Previous') : ''}
${failureNotice(run, 'New')}
${checks.warning}
      ${missingFiles?.length ? '<aside>Missing download checks for ' + missingFiles.map(x => num(x.notes)).join(', ') + ' notes.</aside>' : ''}
      ${performanceChanges(run, previous, warning)}
<div class="links">${links.join('')}</div>
${throughput}
      ${combined ? demand(run.workloads, previous?.workloads) : run.workloads.map((w, i) => '<h2>' + title(w) + '</h2>' + demand([w], previous && [previous.workloads[i]])).join('')}
      ${details('Account mix and concurrency by stage', run.workloads.map(participants).join(''))}
      ${exports}
      <section>
      ${details('Timings and sample counts by stage', '<p id="timings">P95 in milliseconds. Change is the new value minus the previous value. TTFB measures time to first byte. A dash indicates no recorded value or target.</p>' +
        '<div class="timings">' + run.workloads.map((w, i) => breakdown(w, previous?.workloads[i], previous && !warning, i)).join('') + '</div>' + checks.comparison)}
      ${details('Test settings', '<div id="settings">' + (run.workloads.some(w => w.kind === 'PRN') ? '<p>Simulated PRN latency · ' + esc(run.latency) + '</p>' : '') +
        (previous ? '<p>Recorded load settings match.</p>' : '') +
        (cap ? '<p>New run · Average runner CPU usage · ' + num(cap.averageVcpu) + ' of ' + num(cap.cpuLimit) + ' cores. Peak memory · ' +
          num(cap.cgroupPeakBytes / 2 ** 30) + ' of ' + num(cap.memoryBytes / 2 ** 30) + ' GiB. Out-of-memory stops · ' + num(cap.oomKills) + '.</p>' : '') + '</div>')}
      <p class="links"><a href="#top">Back to top</a></p></section>`
  }
}

export function render(run, baseline, change) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Waste obligations · Browser performance comparison</title><style>${css}</style></head><body>
<main>${reportView()(run, baseline, change)}</main>
</body></html>`
}
