// Build a portable report from the browser workloads' own gate results.
// Never embed the raw files. They contain organisation names, IDs and URLs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { traceFields } from './cdp-trace.mjs'
import { throughput } from './browser-throughput.mjs'
import { render } from './browser-report-view.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]))
const stageFields = ['name', 'scheduledAt', 'rate', 'durationMs', 'planned', 'completed', 'missed', 'failed', 'peak', 'busy', 'late']
const timingFields = ['accountType', 'journey', 'step', 'failed', 'count', 'p50', 'p95', 'ttfbP95', 'threshold', 'status', 'skipped']

// Only store aggregates. A percentile of the step percentiles would give
// equal weight to rare and common steps, so pool individual observations.
function percentile(values, fraction = 0.95) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}

function aggregate(values, metrics) {
  const limits = new Set(metrics.map(m => m.threshold))
  return { count: values.length, p95: percentile(values), limit: limits.size === 1 ? metrics[0].threshold : undefined }
}

function stageEvidence(kind, raw, stage, metrics) {
  const counts = { dp: 0, cso: 0 }
  const waits = {}
  const pages = []
  // Keep only the first failed action per stage. Browser errors can contain private data.
  const traces = []
  let firstFailure
  function recordFailure(t, accountType) {
    if (t.passed !== false || t.skipped) return
    const trace = traceFields(t)
    if (trace.traceId) traces.push({ accountType, step: t.step, ...trace })
    if (firstFailure) return
    const timeout = /Timeout (\d+)ms exceeded/i.exec(t.error ?? '')
    firstFailure = { accountType, step: t.step, timeoutMs: timeout ? Number(timeout[1]) : undefined }
  }
  if (kind === 'PRN') {
    for (const r of raw.rows ?? []) {
      if (r.stage === stage.name) recordFailure(r, r.accountType)
    }
    const rows = (raw.rows ?? []).filter(r => r.stage === stage.name && r.passed && !r.skipped && Number.isFinite(r.elapsed))
    const seen = new Set()
    for (const r of rows) {
      const turn = JSON.stringify([r.user, r.iteration])
      if (r.user == null || r.iteration == null || seen.has(turn)) continue
      seen.add(turn)
      if (Object.hasOwn(counts, r.accountType)) counts[r.accountType]++
    }
    for (const [category, download] of [['pages', false], ['downloads', true]]) {
      const matches = r => r.step.endsWith('-csv-download') === download
      waits[category] = aggregate(rows.filter(matches).map(r => r.elapsed), metrics.filter(matches))
    }
  } else {
    const totals = []
    const byStep = new Map()
    for (const slot of raw.slots ?? []) {
      for (const journey of slot.journeys) {
        if (journey.stage !== stage.name) continue
        for (const t of journey.timings) recordFailure(t, slot.accountType)
        if (journey.journeyFailed || !journey.timings.length ||
          journey.timings.some(t => !t.passed || !Number.isFinite(t.elapsed))) continue
        if (Object.hasOwn(counts, slot.accountType)) counts[slot.accountType]++
        totals.push(journey.timings.reduce((sum, t) => sum + t.elapsed, 0))
        for (const t of journey.timings) {
          const id = JSON.stringify([slot.accountType, t.step])
          if (!byStep.has(id)) byStep.set(id, [])
          byStep.get(id).push(t)
        }
      }
    }
    waits.declarations = aggregate(totals, metrics)
    for (const [id, rows] of byStep) {
      const [accountType, step] = JSON.parse(id)
      const times = rows.map(r => r.elapsed)
      pages.push({ accountType, step, count: times.length, p50: percentile(times, 0.5),
        p95: percentile(times), ttfbP95: percentile(rows.map(r => r.ttfb)) })
    }
  }
  const mix = counts.dp + counts.cso === stage.completed && !stage.failed ? counts : undefined
  return { waits, mix, pages, firstFailure, ...(traces.length ? { traces } : {}) }
}

function workload(kind, raw) {
  const meta = raw.meta ?? raw
  const timings = kind === 'PRN' ? raw.summary : raw.gates
  if (!meta.stages?.length || !Array.isArray(timings)) throw new Error('Missing browser stages or timings')
  const stages = meta.stages.map(stage => {
    const metrics = timings.filter(t => t.stage === stage.name).map(t => pick(t, timingFields))
    return { ...pick(stage, stageFields), metrics, ...stageEvidence(kind, raw, stage, metrics) }
  })
  return {
    kind, result: meta.result, used: meta.slotsUsed, pool: meta.poolSize ?? meta.users,
    producers: meta.directProducerUserCount ?? meta.directProducerUsers,
    context: meta.contextMode, think: [meta.thinkTimeMs?.min, meta.thinkTimeMs?.max],
    stages
  }
}

export function summarise({ prn, csoc, runner }) {
  const workloads = []
  if (csoc) workloads.push(workload('CSoC', csoc))
  if (prn) workloads.push(workload('PRN', prn))
  if (!workloads.length) throw new Error('No browser timings found')
  const periods = throughput([csoc, prn].filter(Boolean).map(raw => (raw.meta ?? raw).stages))
  return {
    ...(periods && { throughput: periods }),
    version: 1,
    profile: runner?.profile ?? (prn && csoc ? 'group' : prn?.meta.profile ?? workloads[0].kind),
    latency: prn?.meta.prnLatency ?? 'unrecorded',
    year: prn?.meta.year,
    workloads,
    exports: (prn?.meta.exports ?? []).map(x => ({
      ...pick(x, ['accountType', 'notes', 'year', 'rows', 'elapsed', 'limit', 'status']),
      ...traceFields(x)
    })),
    capacity: runner && pick(runner, ['averageVcpu', 'cpuLimit', 'cgroupPeakBytes', 'memoryBytes', 'oomKills'])
  }
}

function groupMembers(groupHtml) {
  return [...groupHtml.matchAll(/<li>(?:<a [^>]+>)?([a-z0-9-]+)(?:<\/a>)? — /g)].map(m => m[1]).sort()
}

export function loadRun(dir) {
  const group = existsSync(join(dir, 'group'))
  const files = readdirSync(dir)
  const index = join(dir, group ? 'group/index.html' : 'members.html')
  const groupHtml = existsSync(index) ? readFileSync(index, 'utf8') : ''
  const members = groupMembers(groupHtml)
  if (groupHtml.includes('Browser preparation failed. No group load was released.')) {
    return { version: 1, profile: 'group', preparationFailed: true, members, workloads: [], exports: [] }
  }
  const csocDir = join(dir, group ? 'group/browser-load/load-test' : 'frontend/load-test')
  const prnFile = join(dir, group ? 'group/prn-obligations-browser-load' : 'frontend',
    'prn-obligations-load/load-test-results.json')
  const csocFiles = existsSync(csocDir)
    ? readdirSync(csocDir).filter(name => /^load-test-.*\.json$/.test(name)) : []
  if (csocFiles.length > 1) throw new Error('Expected one CSoC timing file per run')
  const run = summarise({
    runner: files.includes('runner-capacity.json') ? read(join(dir, 'runner-capacity.json'))
      : files.includes('runner.json') ? read(join(dir, 'runner.json')) : undefined,
    prn: existsSync(prnFile) ? read(prnFile) : files.includes('prn.json') ? read(join(dir, 'prn.json')) : undefined,
    csoc: csocFiles.length ? read(join(csocDir, csocFiles[0])) : files.includes('csoc.json') ? read(join(dir, 'csoc.json')) : undefined
  })
  if (members.length) run.members = members
  if (group || members.length) {
    run.missing = []
    if ((members.includes('browser-load') || existsSync(join(dir, 'group/browser-load'))) && !run.workloads.some(w => w.kind === 'CSoC')) run.missing.push('CSoC')
    if ((members.includes('prn-obligations-browser-load') || existsSync(join(dir, 'group/prn-obligations-browser-load'))) && !run.workloads.some(w => w.kind === 'PRN')) run.missing.push('PRN')
  }
  return run
}

function inputRun(path) {
  if (!path.endsWith('.json')) return loadRun(path)
  return validateSummary(read(path))
}

function validateSummary(run) {
  if (run?.version !== 1 || !Array.isArray(run.exports) || !Array.isArray(run.workloads) || !run.workloads.length ||
      !run.workloads.every(w => Array.isArray(w.stages) && w.stages.length && w.stages.every(s => Array.isArray(s.metrics)))) {
    throw new Error('Expected a version 1 browser-summary.json')
  }
  return run
}

export function generate(dir, output, previous, change) {
  const run = inputRun(dir)
  const baseline = previous && inputRun(previous)
  writeReport(run, output, baseline, change)
}

function writeReport(run, output, baseline, change) {
  const html = render(run, baseline, change)
  mkdirSync(output, { recursive: true })
  if (!run.preparationFailed) writeFileSync(join(output, 'browser-summary.json'), JSON.stringify(run, null, 2) + '\n')
  writeFileSync(join(output, 'browser-report.html'), html)
}

const portal = 'https://portal.cdp-int.defra.cloud'
const suite = 'waste-obligations-perf-tests'

function runId(input) {
  const url = new URL(input)
  const match = url.pathname.match(/^\/test-suites\/(?:waste-obligations-perf-tests\/runs|(?:test-results\/perf-test\/[^/]+|report\/perf-test)\/waste-obligations-perf-tests)\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:\/index\.html|\/)?$/i)
  if (url.origin !== portal || url.username || url.password || !match) {
    throw new Error('Expected a CDP waste-obligations-perf-tests run or perf-test report URL')
  }
  return match[1].toLowerCase()
}

async function downloadRun(id, request) {
  const root = portal + '/test-suites/report/perf-test/' + suite + '/' + id + '/'
  async function get(path) {
    let response
    try {
      response = await request(root + path, { redirect: 'manual', signal: AbortSignal.timeout(45000) })
    } catch (error) {
      throw new Error('Cannot reach CDP. Check the Defra VPN. ' + (error.cause?.code ?? error.message))
    }
    if (!response.ok) {
      const hint = response.status === 404 ? ' Check that the run has finished and published its results.' : ' Check portal access.'
      throw new Error(path + ' returned HTTP ' + response.status + '.' + hint)
    }
    if (!path.endsWith('.json')) return response.text()
    try {
      return await response.json()
    } catch {
      throw new Error('Expected JSON from ' + path + '. Check portal access and the published results.')
    }
  }
  try {
    const index = await get('index.html')
    if (/href=["']browser-summary\.json["']/.test(index)) {
      return validateSummary(await get('browser-summary.json'))
    }
    // Older CDP runs predate the portable summary. Only fetch known report files.
    const profile = index.match(/\bPROFILE=([a-z0-9-]+)/)?.[1]
    if (!profile) throw new Error('Missing CDP results index. Check portal access.')
    const group = profile === 'group'
    const groupHtml = group ? await get('group/index.html') : ''
    if (groupHtml.includes('Browser preparation failed')) throw new Error('Browser preparation failed. No group load was released.')
    const members = groupMembers(groupHtml)
    const csoc = group ? members.includes('browser-load') : ['browser-load', 'all'].includes(profile)
    const prn = group ? members.includes('prn-obligations-browser-load') :
      ['prn-obligations', 'prn-obligations-browser-load', 'prn-obligations-production-mix'].includes(profile)
    if (!csoc && !prn) throw new Error('No scheduled browser workloads for ' + profile)
    async function csocTimings() {
      const prefix = group ? 'group/browser-load/' : 'frontend/'
      const page = await get(prefix + 'index.html')
      const files = new Set([...page.matchAll(/href=["'](load-test\/load-test-[0-9TZ-]+\.json)["']/g)].map(m => m[1]))
      if (files.size !== 1) throw new Error('Expected one timestamped CSoC timing link')
      return get(prefix + [...files][0])
    }
    const prefix = group ? 'group/prn-obligations-browser-load/' : 'frontend/'
    const [runner, csocData, prnData] = await Promise.all([
      get('runner-capacity.json'),
      csoc && csocTimings(),
      prn && get(prefix + 'prn-obligations-load/load-test-results.json')
    ])
    const result = summarise({ runner, csoc: csocData, prn: prnData })
    if (group) {
      result.members = members
      result.missing = []
    }
    return result
  } catch (error) {
    throw new Error('CDP run ' + id + ' — ' + error.message)
  }
}

export async function compareUrls(current, baseline, output, request = fetch, change) {
  const ids = [runId(current), runId(baseline)]
  if (ids[0] === ids[1]) throw new Error('Choose two different CDP runs')
  const [run, previous] = await Promise.all(ids.map(id => downloadRun(id, request)))
  if ([run, previous].some(r => r.missing?.length || r.preparationFailed)) {
    throw new Error('A run has incomplete browser results. Check the CDP group report.')
  }
  run.cdpRunId = ids[0]
  previous.cdpRunId = ids[1]
  const dir = output ?? join('reports', ids[0] + '-vs-' + ids[1])
  writeReport(run, dir, previous, change)
  writeFileSync(join(dir, 'baseline-summary.json'), JSON.stringify(previous, null, 2) + '\n')
  return resolve(dir, 'browser-report.html')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { positionals: args, values } = parseArgs({
      options: { change: { type: 'string' } },
      allowPositionals: true
    })
    const change = values.change?.trim()
    if (change === '') throw new Error('--change requires a description of the change')
    if (args.some(arg => arg.includes('://'))) {
      if (args.length < 2 || args.length > 3 || args[2]?.includes('://')) {
        throw new Error('Usage: node lib/browser-report.mjs CURRENT_URL BASELINE_URL [OUTPUT_DIR] [--change TEXT]')
      }
      console.log(await compareUrls(args[0], args[1], args[2], fetch, change))
    } else {
      if (args.length !== 3) throw new Error('Usage: node lib/browser-report.mjs CURRENT_DIR_OR_JSON OUTPUT_DIR BASELINE_DIR_OR_JSON [--change TEXT]')
      const [input, output, previous] = args
      generate(input, output, previous, change)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
