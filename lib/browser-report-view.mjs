const css = `
*{box-sizing:border-box}body{margin:0 auto;padding:24px 16px;max-width:920px;font:14px/1.5 system-ui,sans-serif;color:#172d40;background:#fff;font-variant-numeric:tabular-nums}
h1,h2,h3,p{margin:0}h1{font-size:clamp(25px,5vw,36px);letter-spacing:-.035em}h2{font-size:22px}h3{font-size:15px}p,small{color:#475e70}p{margin:6px 0 12px}small{font-size:12px}
header{color:#00695f;font-weight:700;letter-spacing:.1em;text-transform:uppercase;font-size:12px}
section{border-top:1px solid #c9d7dc;margin-top:22px;padding-top:18px}em{font:700 12px system-ui;background:#edf3f7;padding:4px 8px;vertical-align:middle;border-radius:4px}
.grid,.stats{display:grid;grid-template-columns:1fr 1fr;gap:12px}.stats{grid-template-columns:2fr 1fr 1fr;background:#12334b;color:white;padding:14px;border-radius:8px}.stats strong{display:block;font-size:clamp(18px,4vw,28px)}
article,aside{padding:14px;background:#f2f7f8;border-radius:8px}aside{margin-top:12px;background:#fff3d8}.match{background:#e4f4f0;color:#125849}
.bar{display:grid;grid-template-columns:62px 1fr 52px;gap:7px;align-items:center;margin-top:8px;text-align:right}.bar i,.bar b{display:block;height:10px;border-radius:3px;background:#dbe7eb}.bar b{background:#007a70}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;white-space:nowrap;font-size:13px}th,td{text-align:right;padding:7px 6px;border-bottom:1px solid #dde6eb}th{color:#455e70;background:#f2f7f8}th:first-child,td:first-child{text-align:left}
details{margin-top:12px}summary{cursor:pointer;color:#175a87;font-weight:600}details h3{margin-top:12px}.up{color:#a34115}.down{color:#00695f}
@media(max-width:580px){.grid{grid-template-columns:1fr}body{padding:14px 10px}.stats{gap:6px;font-size:12px}th,td{padding:6px 4px}}
nav{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px}button{cursor:pointer;font:600 13px system-ui;padding:9px 12px;color:#12435c;background:white;border:1px solid #9db8c6;border-radius:6px}#choose{background:#00695f;color:white;border-color:#00695f}button:hover{box-shadow:0 0 0 2px #93c5cd}#message{color:#962d15}
article{min-width:0;overflow-wrap:anywhere}svg{width:100%;max-height:160px;display:block}details button{margin:8px 0}.heat{display:block;padding:3px 6px;border-radius:4px}.slower{background:#ffe4cf;color:#923410}.faster{background:#d8f2ea;color:#00604e}.wrap td{white-space:normal;overflow-wrap:anywhere}
@media print{#controls,button{display:none}article,table,.stats{break-inside:avoid}*{print-color-adjust:exact}.scroll{overflow:visible}table{font-size:10px}}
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

  function details(stage, previous) {
    const old = new Map(previous?.metrics.map(m => [key(m), m]))
    const rows = stage.metrics.map(m => {
      const prior = old.get(key(m))
      old.delete(key(m))
      return row([esc(m.accountType?.toUpperCase()) + ' · ' + esc(m.step ?? 'Journey'),
        num(m.count), num(m.p95), ...(previous ? [num(prior?.count), num(prior?.p95), delta(m.p95, prior?.p95)] : []),
        num(m.threshold), num(m.skipped), esc(m.status)])
    })
    for (const m of old.values()) rows.push(row([esc(m.accountType) + ' · ' + esc(m.step ?? 'Journey'),
      '—', '—', num(m.count), num(m.p95), '—', '—', '—', 'Missing']))
    return '<h3>' + esc(stage.name) + '</h3>' + table(['Timing', 'Samples', 'P95',
      ...(previous ? ['Prior n', 'Prior P95', 'Δ ms'] : []), 'Limit', 'Skipped', 'Result'], rows)
  }

  function percent(now, before) {
    if (!Number.isFinite(now) || !Number.isFinite(before) || before <= 0) return '—'
    const value = 100 * (now - before) / before
    return (value > 0 ? '+' : '') + value.toFixed(1) + '%'
  }

  function changesFor(w, previous) {
    return w.stages.flatMap((s, i) => {
      const prior = new Map(previous.stages[i].metrics.map(m => [key(m), m]))
      const rows = s.metrics.map(m => {
        const before = prior.get(key(m))
        prior.delete(key(m))
        return { m, before }
      })
      for (const before of prior.values()) rows.push({ before })
      return rows.map(({ m, before }) => {
        const item = m ?? before
        const diff = [m?.p95, before?.p95].every(Number.isFinite) ? m.p95 - before.p95 : null
        return { m, before, diff, i, id: key(item), label: esc(item.accountType?.toUpperCase()) + ' · ' + esc(item.step ?? 'Journey') }
      })
    })
  }

  function heatmap(w, previous) {
    const changes = changesFor(w, previous)
    const ids = new Map(changes.map(c => [c.id, c.label]))
    const cells = [...ids].map(([id, label]) => row([label, ...w.stages.map((s, i) => {
      const c = changes.find(x => x.id === id && x.i === i)
      if (c?.diff == null) return '—'
      const pct = percent(c.m.p95, c.before.p95)
      return '<span class="heat ' + (c.diff > 0 ? 'slower' : c.diff < 0 ? 'faster' : '') +
        '" title="' + num(c.before.p95) + ' → ' + num(c.m.p95) + ' ms">' + pct + '</span>'
    })]))
    const list = changes.sort((a, b) => (b.diff ?? -Infinity) - (a.diff ?? -Infinity)).map(c =>
      '<tr data-diff="' + (c.diff ?? '') + '">' + [c.label, 'S' + (c.i + 1), num(c.before?.count) + ' → ' + num(c.m?.count),
        num(c.before?.p95), num(c.m?.p95), delta(c.m?.p95, c.before?.p95), percent(c.m?.p95, c.before?.p95),
        num(c.before?.threshold) + ' → ' + num(c.m?.threshold), esc(c.before?.status) + ' → ' + esc(c.m?.status)]
        .map(x => '<td>' + x + '</td>').join('') + '</tr>')
    return '<details' + (ids.size <= 4 ? ' open' : '') + '><summary>Change in P95 by stage</summary>' +
      table(['Timing', ...w.stages.map((s, i) => 'S' + (i + 1))], cells) +
      '</details><details><summary>All timing changes · ' + list.length + '</summary>' +
      '<button type="button" data-order="desc">Show largest reductions first</button>' +
      table(['Timing', 'Stage', 'Samples', 'Prior P95', 'P95', 'Δ ms', 'Δ %', 'Limit ms', 'Result'], list) + '</details>'
  }

  function overview(run, baseline) {
    const all = run.workloads.flatMap((w,i) => changesFor(w, baseline.workloads[i]).map(c => ({ ...c, kind: w.kind })))
    const matches = all.filter(c => c.diff != null).sort((a,b) => b.diff - a.diff)
    const increases = matches.filter(c => c.diff > 0)
    const decreases = matches.filter(c => c.diff < 0)
    const newFailures = all.filter(c => c.m?.status === 'FAIL' && c.before?.status === 'PASS')
    const limits = all.filter(c => c.m && c.before && c.m.threshold !== c.before.threshold)
    const reduced = all.filter(c => c.m?.count < c.before?.count)
    function card(title, c) {
      if (!c) return '<article>' + title + '<h3>None</h3></article>'
      return '<article>' + title + '<h2>' + delta(c.m.p95, c.before.p95) + ' ms · ' +
        percent(c.m.p95, c.before.p95) + '</h2>' + esc(c.kind) + ' · S' + (c.i + 1) + ' · ' + c.label +
        '<p>' + num(c.before.p95) + ' → ' + num(c.m.p95) + ' ms · ' + num(c.before.count) + ' → ' + num(c.m.count) + ' samples</p></article>'
    }
    const highlights = matches.length === 2
      ? matches.map(c => card(c.diff > 0 ? 'Slower' : c.diff < 0 ? 'Faster' : 'Unchanged',c)).join('')
      : card('Largest increase', increases[0]) + card('Largest decrease', decreases.at(-1))
    return '<section><h2>What changed?</h2><p>' + increases.length + ' slower · ' + decreases.length + ' faster · ' +
      matches.filter(c => c.diff === 0).length + ' unchanged · ' + (all.length - matches.length) + ' without paired timings</p>' +
      '<div class="grid">' + highlights +
      '</div><p>' + newFailures.length + ' newly failed timing checks · ' + limits.length + ' changed limits · ' +
      reduced.length + ' smaller samples</p>' + newFailures.map(c => '<aside>' + esc(c.kind) + ' · S' + (c.i+1) + ' · ' +
        c.label + ' · ' + num(c.m.p95) + ' ms against ' + num(c.m.threshold) + ' ms</aside>').join('') + '</section>'
  }

  function chart(label, stages, select, previous) {
    const values = list => list.map(s => s.metrics.filter(m => select(m) && Number.isFinite(m.p95))
      .sort((a,b) => b.p95 - a.p95)[0])
    const now = values(stages)
    const prior = previous ? values(previous.stages) : []
    const limits = [...new Set([...now, ...prior].map(m => m?.threshold).filter(Number.isFinite))]
    const max = Math.max(1, ...[...now,...prior].map(m => m?.p95 ?? 0))
    function line(series, color) {
      const x = i => 27 + 266 * i / (stages.length - 1)
      const y = m => 112 - 90 * m.p95 / max
      return series.map((m,i) => !m ? '' : (series[i-1] ?
        '<line x1="' + x(i-1) + '" x2="' + x(i) + '" y1="' + y(series[i-1]) + '" y2="' + y(m) +
        '" stroke="' + color + '" stroke-width="2.5"/>' : '') +
        '<circle cx="' + x(i) + '" cy="' + y(m) + '" r="4" fill="' + color + '"><title>S' + (i+1) +
        ' · ' + esc(m.accountType) + ' · ' + esc(m.step ?? 'journey') + ' · ' + num(m.p95) + ' ms</title></circle>').join('')
    }
    const plot = stages.length > 1 ? '<svg role="img" aria-label="' + label + ' P95 by stage" viewBox="0 0 320 138">' +
      '<path d="M18 22H302 M18 67H302 M18 112H302" stroke="#cfdee4"/>' + line(prior,'#68788e') + line(now,'#00766a') +
      stages.map((s,i) => '<text text-anchor="middle" x="' + (27 + 266*i/(stages.length-1)) +
        '" y="131" font-size="12">S' + (i+1) + '</text>').join('') + '</svg>' : ''
    const scale = Math.max(max, ...(stages.length === 1 ? limits : []))
    function bar(m, name, old) {
      return '<div class="bar"><span>' + name + '</span><i><b style="background:' + (old ? '#68788e' : '#00766a') +
        ';width:' + (100*(m?.p95 ?? 0)/scale) + '%"></b></i><strong>' + num(m?.p95) + '</strong></div>'
    }
    return '<article><h3>' + label + '</h3><small>Limit ' + (limits.map(num).join(' / ') || '—') + ' ms</small>' + plot +
      now.map((m,i) => (previous ? bar(prior[i], 'S' + (i+1) + ' prior', true) : '') +
        bar(m, 'S' + (i+1) + ' now', false)).join('') + '</article>'
  }

  function section(w, previous) {
    const csoc = w.kind === 'CSoC'
    const pair = (i, field) => (previous ? num(previous.stages[i][field]) + ' → ' : '') + num(w.stages[i][field])
    const csv = m => m.step?.endsWith('-csv-download')
    const charts = csoc ? [['Direct producers', m => m.accountType === 'dp'], ['Compliance schemes', m => m.accountType === 'cso']]
      : [['Pages', m => !csv(m)], ['CSV downloads', csv]]
    return '<section><h2>' + esc(w.kind) + ' <em>' + esc(w.result) + '</em></h2><p>' +
      num(w.pool) + ' accounts · ' + num(w.producers) + ' direct producers · ' + esc(w.context) +
      ' context · pauses ' + w.think.map(num).join('–') + ' ms</p>' +
      table(['Stage', 'Starts/min', 'Minutes', 'Done / plan', 'Missed', 'Failed', 'Peak active'],
        w.stages.map((s, i) => row(['S' + (i + 1), num(s.rate), num(s.durationMs / 60000),
          pair(i, 'completed') + ' / ' + num(s.planned), pair(i,'missed'), pair(i,'failed'), pair(i,'peak')]))) +
      '<p>' + (csoc ? 'Journey P95' : 'Highest step P95 across accounts. The slowest step can vary between runs') +
      ' in ms. Each chart has its own scale.' + (previous ? ' Grey shows the baseline. Green shows the current run.' : '') + '</p>' +
      '<div class="grid">' + charts.map(([label, select]) => chart(label, w.stages, select, previous)).join('') +
      '</div>' + (previous ? heatmap(w, previous) : '') + '<details><summary>Timings and sample counts by stage</summary>' +
      w.stages.map((s, i) => details(s, previous?.stages[i])).join('') + '</details></section>'
  }

  function fixedChecks(checks, previous) {
    if (!checks.length && !previous?.length) return ''
    const remaining = [...(previous ?? [])]
    const rows = checks.map(x => {
      const index = remaining.findIndex(p => p.accountType === x.accountType && p.year === x.year &&
        p.notes === x.notes && p.rows === x.rows)
      const prior = index < 0 ? undefined : remaining.splice(index, 1)[0]
      return row([esc(x.accountType?.toUpperCase()), esc(x.year), num(x.notes), num(x.rows), num(x.elapsed),
        ...(previous ? [num(prior?.elapsed), delta(x.elapsed, prior?.elapsed)] : []), num(x.limit), esc(x.status)])
    })
    for (const x of remaining) rows.push(row([esc(x.accountType?.toUpperCase()), esc(x.year), num(x.notes),
      num(x.rows), '—', num(x.elapsed), '—', '—', 'Missing']))
    return '<section><h2>Fixed CSV checks</h2><p>One download per fixture before scheduled load.</p>' +
      table(['Account', 'Year', 'Notes', 'Rows', 'Time (ms)', ...(previous ? ['Prior ms', 'Δ ms'] : []),
        'Limit (ms)', 'Result'], rows) + '</section>'
  }

  return function draw(run, baseline) {
    if (run.preparationFailed) return '<header>Waste obligations · group</header><h1>Browser preparation failed</h1>' +
      '<aside>No group load was released. Scheduled journeys did not start. No timing comparison is available.</aside>' +
      '<p>' + esc(run.members.join(' · ')) + '</p><p>Check the runner logs for the preparation error before repeating the test.</p>'
    const stages = run.workloads.flatMap(w => w.stages)
    const missedStarts = run.workloads.flatMap(w => w.stages.filter(s => s.missed > 0).map(s =>
      '<aside><strong>' + esc(w.kind) + ' · ' + esc(s.name) + ' · ' + num(s.missed) + ' missed starts</strong><br>' +
      num(s.busy) + ' starts missed because the assigned user was busy · ' + num(s.late) + ' late starts. ' +
      'Timings cover the journeys that ran. The scheduled load was not met.</aside>')).join('')
    const current = settings(run)
    const prior = baseline && settings(baseline)
    const changes = prior && Object.keys(current).filter(k => JSON.stringify(current[k]) !== JSON.stringify(prior[k]))
    const incomplete = run.missing?.length || baseline?.missing?.length
    const compare = baseline && !changes.length && !incomplete
    const showLatency = run.workloads.some(w => w.kind === 'PRN')
    const latencyChanged = showLatency && baseline && baseline.latency !== run.latency
    const comparison = !baseline ? '' : !compare
      ? 'Timing changes hidden. ' + (incomplete ? 'Missing workload results.' : 'Different ' + changes.join(', ') + '.')
      : (latencyChanged ? 'PRN latency changed from ' + esc(baseline.latency) + ' to ' + esc(run.latency) +
        '. Treat these as different scenarios.' : 'Recorded load settings match.') + ' Positive changes mean slower timings.'
    const cap = run.capacity
    const old = compare && baseline.capacity
    const value = (field, divisor = 1) => (old ? num(old[field] == null ? undefined : old[field]/divisor) + ' → ' : '') +
      num(cap?.[field] == null ? undefined : cap[field]/divisor)
    function format(k, source) {
      const v = source[k]
      if (k === 'schedule') return v.map((stages,i) => esc(source.workloads[i]) + ' · ' +
        stages.map(([rate,ms]) => num(rate) + '/min × ' + num(ms/60000) + ' min').join(' → ')).join('<br>')
      if (k === 'account pools') return v.map(([pool,dp],i) => esc(source.workloads[i]) + ' · ' +
        num(pool) + ' accounts (' + num(dp) + ' DP)').join('<br>')
      return esc(Array.isArray(v) ? v.flat().join(', ') : v)
    }
    const stats = [['Completed / planned', num(sum(stages, 'completed')) + ' / ' + num(sum(stages, 'planned'))],
      ['Missed', num(sum(stages, 'missed'))], ['Failed', num(sum(stages, 'failed'))]]
    return `<header>Waste obligations · ${esc(run.profile)}</header><h1>${baseline ? 'Browser run comparison' : 'Browser performance by stage'}</h1>
  <p>Current run · ${date(run)} UTC${showLatency ? ' · PRN latency ' + esc(run.latency) : ''}</p>
  <div class="stats">${stats.map(([label, value]) => '<div>' + label + '<strong>' + value + '</strong></div>').join('')}</div>
  ${missedStarts}
  ${run.missing?.length ? '<aside>Incomplete group. Missing results for ' + esc(run.missing.join(', ')) + '.</aside>' : ''}
  ${baseline ? '<aside class="' + (compare && !latencyChanged ? 'match' : '') + '">Baseline ' + date(baseline) + ' UTC · ' + comparison + '</aside>' : ''}
  ${compare ? overview(run, baseline) : ''}
  ${changes?.length ? '<div class="wrap">' + table(['Setting','Baseline','Current'], changes.map(k => row([esc(k),format(k,prior),format(k,current)]))) + '</div>' : ''}
  <p>Starts are scheduled per workload. Peak active counts simultaneous journeys. Small samples make P95 less reliable.</p>
  ${run.workloads.map((w, i) => section(w, compare ? baseline.workloads[i] : undefined)).join('')}
  ${fixedChecks(run.exports, compare ? baseline.exports : undefined)}
  ${cap ? '<section><h2>Test runner</h2><p>Average CPU ' + value('averageVcpu') + ' / ' + num(cap.cpuLimit) + ' vCPU · Peak memory ' + value('cgroupPeakBytes', 2 ** 30) + ' / ' + num(cap.memoryBytes / 2 ** 30) + ' GiB · Out-of-memory kills ' + value('oomKills') + '</p></section>' : ''}
  `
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
<div id="controls" hidden><nav>
<button id="choose">Compare with baseline</button><input type="file" hidden id="file" accept=".json,application/json">
<button id="summary">Save current JSON</button><button id="save" ${baseline ? '' : 'hidden'}>Save comparison HTML</button>
<button id="reset" ${baseline ? '' : 'hidden'}>Clear baseline</button></nav>
<small>Choose a previous browser-summary.json. Both files stay on your device.</small><p id="message" role="alert"></p></div>
<main id="results">${reportView()(run,baseline)}</main>
<script type="application/json" id="current">${json(run)}</script>

<script type="module">${reportView.toString()}
(${attach.toString()})()</script></body></html>`
}
