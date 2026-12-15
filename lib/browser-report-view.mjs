const css = `
*{box-sizing:border-box}body{max-width:850px;margin:auto;padding:32px 20px;color:#152e42;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
header{color:#00685e;font-size:12px;font-weight:750;letter-spacing:.12em;text-transform:uppercase}
h1,h2,h3,p{margin:0}h1{font-size:clamp(25px,4vw,34px);line-height:1.2;letter-spacing:-.035em;margin:8px 0}
h2{font-size:22px;letter-spacing:-.02em}h3{font-size:16px}p,small{color:#475e70}p{margin:5px 0 12px}
section{margin-top:22px;padding-top:18px;border-top:1px solid #cedde1}
aside{border-left:4px solid #cf8005;background:#fff5dd;margin:16px 0;padding:12px 16px}aside p:last-child{margin-bottom:0}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:right;padding:8px;border-bottom:1px solid #dae4e8;white-space:nowrap}
th{color:#465f70;background:#f2f7f8;font-size:13px}th:first-child,td:first-child{text-align:left;white-space:normal}
details{margin:12px 0}summary{cursor:pointer;color:#145980;font-weight:650}details details{padding-left:12px;border-left:2px solid #d9e5eb}
details h3{margin-top:14px}td details{margin:0}td details p{min-width:200px;font-size:13px}
.up{color:#993e14}.down{color:#00695f}i{display:inline-block;width:55%;background:#e0efef;height:10px;border-radius:3px;margin-right:10px}
b{display:block;background:#00766f;height:100%;border-radius:3px}nav{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0}
button{cursor:pointer;background:white;border:1px solid #93b0c0;color:#145980;border-radius:4px;padding:7px;font-weight:600}
@media(max-width:600px){body{padding:18px 10px}th,td{padding:6px;font-size:12px}i{width:35%}details details{padding-left:5px}}
@media print{#controls,button{display:none}table,aside{break-inside:avoid}*{print-color-adjust:exact}}
`
// The same renderer runs in Node and in the standalone HTML. Keep it self-contained.
function reportView() {
  const esc = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
  const num = value => Number.isFinite(value) ? value.toLocaleString('en-GB', { maximumFractionDigits: Math.abs(value) < 1 ? 3 : 2 }) : '—'
  const date = run => esc(run.workloads[0].stages[0].scheduledAt?.replace('T', ' ').slice(0, 19))
  const key = m => JSON.stringify([m.accountType, m.journey, m.step])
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
  const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toLocaleString('en-GB', {
    maximumFractionDigits: ms > 0 && ms < 10 ? 3 : 2
  }) + ' s' : '—'
  const pair = (before, now, compare) => compare ? [before, '<strong>' + now + '</strong>'] : [now]
  const headings = compare => compare ? ['Previous test', 'This test'] : ['This test']
  const details = (heading, body) => '<details><summary>' + heading + '</summary>' + body + '</details>'
  const metrics = stage => [...stage.metrics, ...(stage.pages ?? [])]

  function match(stage, previous) {
    const old = new Map(previous ? metrics(previous).map(m => [key(m), m]) : [])
    const pairs = metrics(stage).map(now => {
      const before = old.get(key(now))
      old.delete(key(now))
      return { now, before, diff: now.p95 != null && before?.p95 != null ? now.p95 - before.p95 : undefined }
    })
    for (const before of old.values()) pairs.push({ before })
    return pairs.sort((a, b) => (b.diff ?? -Infinity) - (a.diff ?? -Infinity))
  }

  function timingRow({ now, before, diff }, compare) {
    const m = now ?? before
    const step = m.step?.replace(/^(direct-producer|cso)-/, '')
    const name = step ? esc(Object.hasOwn(labels, step) ? labels[step] : step) : 'Whole declaration'
    const describe = value => {
      if (!value) return 'Missing'
      const text = [num(value.count) + ' samples']
      if (value.status) text.push(esc(value.status))
      if (Number.isFinite(value.p50)) text.push('Median ' + num(value.p50) + ' ms')
      if (Number.isFinite(value.ttfbP95)) text.push('First byte ' + num(value.ttfbP95) + ' ms')
      if (Number.isFinite(value.threshold)) text.push('Target ' + num(value.threshold) + ' ms')
      if (value.skipped) text.push('Skipped ' + num(value.skipped))
      if (value.failed) text.push('Failed ' + num(value.failed))
      return text.join('. ') + '.'
    }
    const info = (compare ? '<p>Previous test · ' + describe(before) + '</p>' : '') +
      '<p>This test · ' + describe(now) + '</p><small>' + esc(m.step ?? 'Whole declaration') + '</small>'
    const change = delta(now?.p95, before?.p95)
    const percent = before?.p95 > 0 && Number.isFinite(diff) ? ' (' + (diff > 0 ? '+' : '') + num(100 * diff / before.p95) + '%)' : ''
    return row([details(name, info), ...pair(num(before?.p95), num(now?.p95), compare),
      ...(compare ? [change + percent] : []), now ? esc(now.status) : 'Missing'])
      .replace('<tr>', '<tr data-diff="' + (Number.isFinite(diff) ? diff : '') + '">')
  }

  function breakdown(w, prior) {
    const sections = w.stages.map((s, i) => {
      const pairs = match(s, prior?.stages[i])
      const types = new Set(pairs.map(p => (p.now ?? p.before).accountType))
      const groups = [...types].map(type => {
        const list = pairs.filter(p => (p.now ?? p.before).accountType === type)
        return details(account(type), (prior ? '<button data-order="desc">Show largest reductions first</button>' : '') +
          table(['Browser action', ...headings(prior), ...(prior ? ['Change'] : []), 'Result'], list.map(p => timingRow(p, prior))))
      })
      return details('Stage ' + (i + 1) + ' · ' + num(s.rate) + ' starts per minute', groups.join(''))
    })
    return '<h3>' + title(w) + '</h3>' + sections.join('')
  }

  function fixedChecks(checks, prior) {
    const id = x => JSON.stringify([x.accountType, x.year, x.notes])
    const old = new Map(prior?.map(x => [id(x), x]))
    const rows = checks.map(x => {
      const before = old.get(id(x))
      old.delete(id(x))
      return row([account(x.accountType), num(x.notes), num(x.rows), ...pair(seconds(before?.elapsed), seconds(x.elapsed), prior),
        ...(prior ? [delta(x.elapsed, before?.elapsed)] : []), seconds(x.limit), esc(x.status)])
    })
    for (const x of old.values()) rows.push(row([account(x.accountType), num(x.notes), '—', seconds(x.elapsed), '—', '—', '—', 'Missing']))
    if (!rows.length) return ''
    return details('Downloads checked before the test', '<p>Each file size was tested once, separately from the scheduled tasks.</p>' +
      table(['Account', 'Notes', 'File rows', ...headings(prior), ...(prior ? ['Change (ms)'] : []), 'Target', 'Result'], rows))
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

  const activities = { pages: 'Use a recycling note or obligations page', declarations: 'Complete a declaration', downloads: 'Download recycling notes' }
  function demand(workloads, previous) {
    const stages = workloads[0].stages
    const peak = Math.max(...stages.map(s => s.rate))
    const index = stages.findIndex(s => s.rate === peak)
    const waits = []
    const allStages = []
    const stageHeaders = ['Activity', ...stages.map((_, i) => 'Stage ' + (i + 1))]
    for (const [i, w] of workloads.entries()) {
      for (const [name, label] of Object.entries(activities)) {
        const current = w.stages[index].waits?.[name]
        const before = previous?.[i].stages[index].waits?.[name]
        if (!current?.count && !before?.count) continue
        waits.push(row([label, ...pair(seconds(before?.p95), seconds(current?.p95), previous), seconds(current?.limit)]))
        if (previous) allStages.push(row([label + ' · previous', ...previous[i].stages.map(s => seconds(s.waits?.[name]?.p95))]))
        allStages.push(row([label + (previous ? ' · this test' : ''), ...w.stages.map(s => seconds(s.waits?.[name]?.p95))]))
      }
    }
    const rows = stages.map((s, i) => {
      const group = workloads.map(w => w.stages[i])
      return row([String(i + 1), num(s.durationMs / 60000) + ' min',
        '<i><b style="width:' + (peak > 0 ? 100 * s.rate / peak : 0) + '%"></b></i>' + num(sum(group, 'rate')),
        num(sum(group, 'completed')) + ' of ' + num(sum(group, 'planned'))])
    })
    return '<section><h2>How long did people wait?</h2><p>At the busiest stage (stage ' + (index + 1) +
      '), 95% of successful measurements took this long or less. Pauses between actions are excluded.</p>' +
      (waits.length ? table(['Activity', ...headings(previous), 'Target'], waits) +
        '<small>These figures combine account types. The test checks each account type and recycling note action separately.</small>' +
        details('Compare waiting times across stages', table(stageHeaders, allStages))
        : '<p>Combined timings are unavailable. See the individual actions below.</p>') +
      '</section><section><h2>How demand increased</h2><p>' +
      (workloads.length > 1 ? 'The test scheduled equal numbers of recycling note tasks and compliance declarations. ' : '') +
      'Starts per minute count new tasks. Several can be in progress at once.</p>' +
      table(['Stage', 'Duration', 'Starts per minute', 'Completed'], rows) + '</section>'
  }

  function participants(w) {
    const split = Number.isFinite(w.producers) && Number.isFinite(w.pool)
      ? ' (' + num(w.producers) + ' direct producers and ' + num(w.pool - w.producers) + ' compliance schemes)' : ''
    return '<p><strong>' + title(w) + '</strong> · ' + num(w.pool) + ' accounts available' + split +
      (Number.isFinite(w.used) ? '. The test used ' + num(w.used) + ' of them' : '') + '.</p>' +
      table(['Stage', 'Direct producer tasks', 'Scheme tasks', 'Peak active tasks', 'Missed', 'Failed'],
        w.stages.map((s, i) => row([String(i + 1), num(s.mix?.dp), num(s.mix?.cso), num(s.peak), num(s.missed), num(s.failed)])))
  }

  function findings(run, previous) {
    const pairs = run.workloads.flatMap((w, i) => w.stages.flatMap((s, j) => match(s, previous?.workloads[i].stages[j])))
    const failed = pairs.filter(p => p.now?.status === 'FAIL')
    const skipped = pairs.filter(p => p.now?.status === 'SKIPPED' || p.now?.skipped > 0)
    const warnings = []
    if (failed.length) warnings.push(num(failed.length) + ' timing checks failed.')
    if (skipped.length) warnings.push(num(skipped.length) + ' checks had skipped actions.')
    if (run.workloads.some(w => w.result === 'FAIL')) warnings.push('The test recorded a failed workload.')
    let comparison = ''
    if (previous) {
      const matched = pairs.filter(p => p.now && p.before)
      comparison = '<p>Newly failed checks · ' + num(failed.filter(p => p.before?.status === 'PASS').length) +
        '. Changed targets · ' + num(matched.filter(p => p.now.threshold !== p.before.threshold).length) +
        '. Smaller samples · ' + num(matched.filter(p => p.now.count < p.before.count).length) +
        '. Unmatched actions · ' + num(pairs.length - matched.length) + '.</p>'
    }
    return { warning: warnings.length ? '<aside>' + warnings.join(' ') + '</aside>' : '', comparison }
  }

  function accountSummary(workloads) {
    const groups = workloads.map(w => title(w) + (Number.isFinite(w.used) ? ' used ' + num(w.used) + ' accounts' +
      (w.used < sum(w.stages, 'completed') ? ' repeatedly' : '') : ' had ' + num(w.pool) + ' accounts available'))
    const shares = workloads.map(w => w.pool && Number.isFinite(w.producers) ? w.producers * 100 / w.pool : undefined)
    if (Number.isFinite(shares[0]) && new Set(shares).size === 1) {
      groups.push((workloads.length === 1 ? 'The account pool was ' : 'Both account pools were ') +
        num(shares[0]) + '% direct producers and ' + num(100 - shares[0]) + '% compliance schemes')
    }
    return groups.join('. ') + '.'
  }

  return function draw(run, baseline) {
    if (run.preparationFailed) return '<h1>Browser preparation failed</h1><p>No group load was released.</p>'
    const current = settings(run)
    const prior = baseline && settings(baseline)
    const changes = prior ? Object.keys(current).filter(k => JSON.stringify(current[k]) !== JSON.stringify(prior[k])) : []
    const incomplete = run.missing?.length || baseline?.missing?.length
    const previous = changes.length || incomplete ? undefined : baseline
    const stages = run.workloads.flatMap(w => w.stages)
    const completed = sum(stages, 'completed')
    const planned = sum(stages, 'planned')
    const success = !run.missing?.length && planned > 0 && completed === planned && !sum(stages, 'failed') && !sum(stages, 'missed')
    const headline = success ? 'All ' + num(planned) + ' scheduled tasks finished successfully' :
      num(completed) + ' of ' + num(planned) + ' scheduled tasks finished successfully'
    const intro = run.workloads.map(w => num(sum(w.stages, 'completed')) + (w.kind === 'PRN' ? ' recycling note tasks' : ' compliance declarations')).join(' and ')
    const checks = findings(run, previous)
    const priorCompleted = previous && sum(previous.workloads.flatMap(w => w.stages), 'completed')
    const previousResult = previous && priorCompleted !== completed
      ? ' The previous test completed ' + num(priorCompleted) + ' of ' + num(planned) + ' tasks.' : ''
    const slow = run.exports.filter(x => x.status === 'SLOW' || x.status === 'FAIL' || x.elapsed > x.limit)
    const file = slow.slice().sort((a, b) => b.elapsed - a.elapsed)[0]
    const old = previous?.exports.find(x => x.accountType === file?.accountType && x.notes === file?.notes && x.year === file?.year)
    const missingFiles = previous?.exports.filter(x => !run.exports.some(y =>
      y.accountType === x.accountType && y.year === x.year && y.notes === x.notes))
    const cap = run.capacity
    const combined = together(run.workloads) && (!previous || together(previous.workloads))
    return `<header>Waste obligations · Browser performance</header>
      <h1>${headline}</h1><p>Simulated users completed ${intro}.${previousResult}${success ? '' : ' Missed tasks · ' + num(sum(stages, 'missed')) + '. Failed tasks · ' + num(sum(stages, 'failed')) + '.'}</p>
      <small>This test · ${date(run)} UTC${baseline ? ' &nbsp; Previous test · ' + date(baseline) + ' UTC' : ''}</small>
      ${incomplete ? '<aside>Incomplete group. Missing results for ' + esc([...(run.missing ?? []), ...(baseline?.missing ?? [])].join(', ')) + '.</aside>' : ''}
      ${changes.length ? '<aside>Timing changes hidden. Different ' + changes.join(', ') + '.</aside>' : ''}
      ${previous && run.latency !== previous.latency ? '<aside>Simulated delay for recycling notes changed from ' + esc(previous.latency) + ' to ' + esc(run.latency) + '.</aside>' : ''}
      ${checks.warning}
      ${missingFiles?.length ? '<aside>Missing download checks for ' + missingFiles.map(x => num(x.notes)).join(', ') + ' notes.</aside>' : ''}
      ${file ? '<aside><h3>' + (slow.length === 1 ? 'One download missed its target' : num(slow.length) + ' downloads missed their target') +
        '</h3><p>The test checked each file once before the scheduled tasks. The file for ' + num(file.notes) + ' notes ' +
        (file.status === 'FAIL' ? 'failed its check' : 'took <strong>' + seconds(file.elapsed) + '</strong> against a target of ' + seconds(file.limit)) +
        '.' + (Number.isFinite(old?.elapsed) ? ' The previous time was ' + seconds(old.elapsed) + '.' : '') + '</p></aside>' : ''}
      ${combined ? demand(run.workloads, previous?.workloads) : run.workloads.map((w, i) => '<h2>' + title(w) + '</h2>' + demand([w], previous && [previous.workloads[i]])).join('')}
      <p>${accountSummary(run.workloads)}</p>
      ${details('Who took part in each stage?', run.workloads.map(participants).join(''))}
      <section><h2>Explore the results</h2>
      ${details('Individual pages and actions by stage', '<p>Times are in milliseconds. The 95th percentile means 95% of measurements took this long or less. Positive changes mean longer waits. Select an action for sample sizes, median times and the time to the first byte of the final page request (95th percentile). A dash means no figure was recorded.</p>' +
        checks.comparison + run.workloads.map((w, i) => breakdown(w, previous?.workloads[i])).join(''))}
      ${fixedChecks(run.exports, previous?.exports)}
      ${details('Test settings', '<p>Profile · ' + esc(run.profile) + '. Simulated delay for recycling notes · ' + esc(run.latency) + '.</p>' +
        (previous ? '<p>Recorded load settings match.</p>' : '') +
        (cap ? '<p>Average processor use · ' + num(cap.averageVcpu) + ' of ' + num(cap.cpuLimit) + ' cores. Peak memory · ' +
          num(cap.cgroupPeakBytes / 2 ** 30) + ' of ' + num(cap.memoryBytes / 2 ** 30) + ' GiB. Out-of-memory stops · ' + num(cap.oomKills) + '.</p>' : ''))}</section>`
  }
}

function attach() {
  const byId = id => document.getElementById(id)
  const run = JSON.parse(byId('current').textContent)
  const draw = reportView()
  function show(previous) {
    const html = draw(run, previous)
    byId('results').innerHTML = html
    byId('reset').hidden = !previous
    byId('save').hidden = !previous
    byId('message').textContent = ''
  }
  byId('choose').onclick = () => byId('file').click()
  byId('file').onchange = async e => {
    const file = e.target.files[0]
    if (!file) return
    try {
      const data = JSON.parse(await file.text())
      if (data?.version !== 1 || !Array.isArray(data.exports) || !Array.isArray(data.workloads) ||
        !data.workloads.length || !data.workloads.every(w => Array.isArray(w.stages) && w.stages.length &&
          w.stages.every(s => Array.isArray(s.metrics)))) throw new Error()
      show(data)
    } catch {
      show(null)
      byId('message').textContent = 'Cannot compare this file. Choose a version 1 browser-summary.json.'
    } finally {
      e.target.value = ''
    }
  }
  byId('reset').onclick = () => show(null)
  byId('results').onclick = event => {
    const button = event.target.closest('button[data-order]')
    if (!button) return
    const tbody = button.nextElementSibling.querySelector('tbody')
    const asc = button.dataset.order === 'desc'
    const rows = [...tbody.rows].sort((a,b) => {
      const x = a.dataset.diff
      const y = b.dataset.diff
      if (!x || !y) return Number(!x) - Number(!y)
      return asc ? x-y : y-x
    })
    tbody.append(...rows)
    button.dataset.order = asc ? 'asc' : 'desc'
    button.textContent = asc ? 'Show largest increases first' : 'Show largest reductions first'
  }
  function download(name, content, type) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([content], {type}))
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
  byId('save').onclick = () => download('browser-comparison.html',
    '<!doctype html>' + document.documentElement.outerHTML, 'text/html')
  byId('summary').onclick = () => download('browser-summary.json', JSON.stringify(run,null,2), 'application/json')
  byId('controls').hidden = false
}

export function render(run, baseline) {
  if (run.preparationFailed) return '<!doctype html><html lang="en"><meta charset="utf-8"><title>Browser preparation failed</title><style>' +
    css + '</style><body>' + reportView()(run) + '</body></html>'
  const json = value => JSON.stringify(value ?? null).replaceAll('<', '\\u003c')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Waste obligations · Browser performance</title><style>${css}</style></head><body>
<main id="results">${reportView()(run,baseline)}</main>
<details id="controls" hidden><summary>Compare another test or save a copy</summary><nav>
<button id="choose">Compare with baseline</button><input type="file" hidden id="file" accept=".json,application/json">
<button id="summary">Save current JSON</button><button id="save" ${baseline ? '' : 'hidden'}>Save comparison HTML</button>
<button id="reset" ${baseline ? '' : 'hidden'}>Clear baseline</button></nav>
<small>Choose a previous browser-summary.json. Both files stay on your device.</small><p id="message" role="alert"></p></details>
<script type="application/json" id="current">${json(run)}</script>

<script type="module">${reportView.toString()}
(${attach.toString()})()</script></body></html>`
}
