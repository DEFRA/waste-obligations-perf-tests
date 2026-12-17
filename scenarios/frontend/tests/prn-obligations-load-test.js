import { traceLog } from '../lib/response-trace.js'
// Browser load test of the Accept & Reject PRNs and Manage Obligations pages.
// LOAD_TEST_PRN_USER_COUNT virtual users (LOAD_TEST_CSO_PERCENTAGE of them
// compliance scheme users) each sign in once with their own session, then
// take turns starting a full set of journeys on a fixed arrival schedule.
// Each step is timed as in csoc-load-test.js; the run fails on any failed step
// or a step whose P95 exceeds its limit: LOAD_TEST_PRN_STEP_P95_MS for a page,
// LOAD_TEST_PRN_DOWNLOAD_P95_MS for a file download (lib/step-thresholds.js).
//
// Off LOCAL, each user works on its own organisation: the load-test stub
// allocates one per user, the user sends that allocation's
// X-EPR-Load-Test-Session header, and accepts and rejects only that
// organisation's notes. On LOCAL there are no allocations, so all users of an
// account share its organisation; the run first gives each account lots of
// notes and restores the PRN database afterwards. Either way the users of one
// organisation share its notes through one pool, so concurrent journeys never
// accept or reject the same note.

import { allocateWithExports, compareExports } from '../lib/export-comparison.js'
import { chromium } from '@playwright/test'
import { browserPlan, plannedStarts, runPlan, writePlan, thinkBounds, thinkTime } from '../../../lib/arrival-plan.mjs'
import { browserDispatcher, browserRotation } from '../lib/browser-arrivals.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { frontendResults, baseUrl, obligationYear } from '../lib/config.js'
import { signInAt } from '../lib/auth.js'
import { productionTurn, journeys, journeyForIteration, journeyContext, signInTarget } from '../lib/prn-obligations-steps.js'
import { sessionChecks } from '../lib/prn-session-checks.js'
import { runJourney } from '../lib/prn-journey-runner.js'
import { browserContextMode, browserSession } from '../lib/browser-session.js'
import { runnerSnapshot, reportedCapacity, capacityLabel } from '../lib/runner-capacity.js'
import { PrnPool } from '../lib/prn-pool.js'
import { downloadStepNames, stepP95Thresholds, thresholdFor } from '../lib/step-thresholds.js'
import { snapshotPath, localPrnDataEnabled, prepareLocalPrns, prnsPerAccount, restoreLocalPrns } from '../lib/local-prn-data.js'
import {
  loadTestSessionHeaders,
  loadTestUserMix
} from '../lib/load-test-session.js'

const RESULTS_DIR = path.resolve(frontendResults(), 'prn-obligations-load')
// Each allocated organisation's pool is read from the API before the run.
const POOL_LOAD_CONCURRENCY = 5

// Notes each iteration of every journey uses: accept 1, reject 1, accept selected 2.
const NOTES_PER_ITERATION = 4

function requireEnvironmentValue(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} must be set in the environment`)
  }
  return value
}

function accountsForMix({ directProducerUserCount, complianceSchemeUserCount }) {
  const accounts = []
  if (directProducerUserCount > 0) {
    accounts.push({
      type: 'dp',
      label: 'Direct Producer',
      userCount: directProducerUserCount,
      email: requireEnvironmentValue('EPR_USER_EMAIL'),
      password: requireEnvironmentValue('EPR_USER_PASSWORD'),
      organisationId: requireEnvironmentValue('EPR_ORG_ID'),
      journey: 'producer'
    })
  }
  if (complianceSchemeUserCount > 0) {
    accounts.push({
      type: 'cso',
      label: 'Compliance Scheme Officer',
      userCount: complianceSchemeUserCount,
      email: requireEnvironmentValue('EPR_CSO_USER_EMAIL'),
      password: requireEnvironmentValue('EPR_CSO_USER_PASSWORD'),
      organisationId: requireEnvironmentValue('WASTE_OBLIGATION_CSO_ORG_ID'),
      journey: 'cso'
    })
  }
  return accounts
}

function checkPoolSize(label, pool, needed) {
  console.log(`[${label}] ${pool.remaining} PRNs and PERNs awaiting acceptance; the run uses ${needed}`)
  if (pool.remaining < needed) {
    throw new Error(`${label} has ${pool.remaining} notes awaiting acceptance but the run needs ${needed}`)
  }
}

// Runs `task` over `items`, at most `limit` at a time.
async function mapLimited(items, limit, task) {
  const results = new Array(items.length)
  let next = 0

  async function worker() {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await task(items[index])
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

// One user per organisation the load-test stub allocates for this run. Users
// still sign in as the account's seeded login; the X-EPR-Load-Test-Session
// header tells the stub which allocated organisation that user is acting for.
function usersForAllocations(accounts, { runId, directProducerAllocations, complianceSchemeAllocations }) {
  console.log(`Initialised load-test run ${runId}`)

  const accountByType = new Map(accounts.map((account) => [account.type, account]))
  const allocated = [
    ...directProducerAllocations.map((allocation) => ({ account: accountByType.get('dp'), allocation })),
    ...complianceSchemeAllocations.map((allocation) => ({ account: accountByType.get('cso'), allocation }))
  ].map((entry, position) => ({ ...entry, index: position + 1 }))
  return allocated.map(({ account, allocation, index }) => ({
    index, account, organisationId: allocation.organisationId,
    headers: loadTestSessionHeaders(runId, allocation.userIndex)
  }))
}

function usersForSharedAccounts(accounts) {
  return accounts.flatMap(account => Array.from({ length: account.userCount },
    () => ({ account, organisationId: account.organisationId })))
    .map((user, index) => ({ ...user, index: index + 1 }))
}

// A partial rotation only consumes notes for the users who get a turn.
// LOCAL users can share an organisation and must draw from the same pool.
export function noteBudgets(users, planned) {
  const budgets = new Map()
  const rotation = browserRotation(users)
  for (let i = 0; i < planned; i++) {
    const id = rotation[i % rotation.length].organisationId
    budgets.set(id, (budgets.get(id) ?? 0) + NOTES_PER_ITERATION)
  }
  return budgets
}

async function preparePools(users, budgets, year) {
  const pools = new Map()
  await mapLimited([...budgets], POOL_LOAD_CONCURRENCY, async ([id, needed]) => {
    const pool = await PrnPool.load(id, year)
    checkPoolSize(id, pool, needed)
    pools.set(id, pool)
  })
  for (const user of users) user.pool = pools.get(user.organisationId)
}

// Sign in on the first scheduled start for this slot. Login contributes to
// in-flight work, but is outside the measured page steps.
async function signIn(browser, user, url) {
  const context = await browser.newContext({
    baseURL: url,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 720 }
  })
  try {
    const page = await context.newPage()
    const target = signInTarget(user.account.journey, user.account.organisationId)
    await signInAt(page, { email: user.account.email, password: user.account.password, ...target })
    return await context.storageState()
  } finally {
    await context.close()
  }
}

// Keep authentication exceptions out of the report. They can contain credentials.
export function turnFailure(user, stage, index, iteration, rows) {
  const stepFailed = rows.some(row => row.user === user.index && row.iteration === iteration && !row.passed && !row.skipped)
  const phase = !user.storageState ? 'authentication' : stepFailed ? 'journey' : 'browser setup'
  return { stage, start: index + 1, user: user.index, accountType: user.account.type, phase }
}

async function runIteration(browser, user, url, stage, iteration, arrivalIndex, mode, rows, recordRequest) {
  user.storageState ??= await signIn(browser, user, url)
  user.session ??= browserSession(browser, {
    storageState: user.storageState,
    baseURL: url,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 720 },
    extraHTTPHeaders: user.headers
  }, mode)
  let failed = false
  const turns = process.env.PROFILE === 'prn-obligations-production-mix'
    ? productionTurn(arrivalIndex)
    : journeys.map(journey => journeyForIteration(journey, arrivalIndex))
  for (const [index, journey] of turns.entries()) {
    if (index > 0) await thinkTime()
    const ctx = journeyContext(user.account.journey, user.organisationId, user.pool)
    ctx.recordRequest = recordRequest
    const steps = await user.session.visit(page => runJourney(page, journey, ctx, thinkTime), recordRequest)
    for (const row of steps) {
      if (!row.passed && !row.skipped) {
        console.error(`[${stage} user ${user.index}] ${row.step} failed${traceLog(row)}: ${row.error}`)
        failed = true
      }
      rows.push({ stage, user: user.index, accountType: user.account.type, iteration, ...row })
    }
  }
  if (failed) throw new Error(`User ${user.index} failed iteration ${iteration}`)
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

export function summarise(rows) {
  const byStep = new Map()

  for (const row of rows) {
    const key = `${row.stage}|${row.accountType}|${row.journey}|${row.step}`
    const entry = byStep.get(key) ?? {
      stage: row.stage,
      accountType: row.accountType,
      journey: row.journey,
      step: row.step,
      timings: [],
      firstBytes: [],
      failed: 0,
      skipped: 0,
      skipReason: null
    }
    if (row.skipped) {
      entry.skipped++
      entry.skipReason = row.skipped
    } else if (!row.passed) {
      entry.failed++
    } else {
      entry.timings.push(row.elapsed)
      if (Number.isFinite(row.ttfb) && row.ttfb >= 0) entry.firstBytes.push(row.ttfb)
    }
    byStep.set(key, entry)
  }

  return [...byStep.values()].map(({ timings, firstBytes, ...entry }) => {
    const sorted = [...timings].sort((a, b) => a - b)
    return {
      ...entry,
      count: sorted.length,
      min: sorted[0] ?? null,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      ttfbP95: percentile(firstBytes.sort((a, b) => a - b), 95),
      p99: percentile(sorted, 99),
      max: sorted.at(-1) ?? null
    }
  })
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

export async function writeReport(summary, meta, timings, session, directory = RESULTS_DIR) {
  meta = { ...meta, prnLatency: session?.prnLatency ?? 'off' }
  await fs.writeFile(path.join(directory, 'load-test-results.json'), JSON.stringify({ meta, summary, rows: timings }, null, 2))
  const cell = (value) => `<td>${value == null ? '—' : escapeHtml(value)}</td>`
  const rows = summary
    .map((entry) => {
      const { status } = entry
      return `<tr>${cell(entry.stage)}${cell(entry.accountType)}${cell(entry.journey)}${cell(entry.step)}${cell(entry.count)}${cell(entry.failed)}${cell(entry.skipped ? `${entry.skipped}: ${entry.skipReason}` : 0)}${cell(entry.p50)}${cell(entry.p95)}${cell(entry.p99)}${cell(entry.max)}${cell(entry.ttfbP95)}${cell(entry.threshold)}${cell(status)}</tr>`
    })
    .join('\n')

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PRN and obligations load test</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:24px}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}th{background:#f3f3f3}</style></head>
<body><h1>Accept &amp; Reject PRNs and Manage Obligations: browser load test</h1>
<p>${escapeHtml(meta.profile)} · ${escapeHtml(meta.startedAt)} to ${escapeHtml(meta.finishedAt)} · ${escapeHtml(meta.url)} · year ${meta.year} · ${meta.slotsUsed} of ${meta.users} user slots used (${meta.directProducerUsers} DP, ${meta.complianceSchemeUsers} CSO) · ${meta.organisations} allocated organisation(s) · <a href="arrival-plan.html">${meta.planned} scheduled iterations and actual starts by stage</a> · step P95 threshold ${meta.p95Thresholds.page} ms, downloads ${meta.p95Thresholds.download} ms</p>
<p><a href="load-test-results.json" download>Download PRN journey stats and timings (JSON)</a></p>
<p>Browser load result <strong>${meta.result}</strong> · ${escapeHtml(meta.window)} · pauses ${meta.thinkTimeMs.min}–${meta.thinkTimeMs.max} ms</p>
${meta.failures.map(f => `<p>${escapeHtml(f.stage)} · start ${f.start} · user ${f.user} (${f.accountType}) · ${f.phase} failed</p>`).join('')}
<p>Azure stub PRN latency: ${escapeHtml(meta.prnLatency)}</p>
<p>Browser context per ${escapeHtml(meta.contextMode)} · ${escapeHtml(capacityLabel(meta.capacity))}</p>
${meta.exports.length ? `<h2>Fixed export comparison</h2>
<p>One download per size before scheduled load. SLOW flags a single sample above ${meta.p95Thresholds.download} ms. Failed validation fails the run.</p>
<table><thead><tr><th>Account</th><th>Notes</th><th>CSV rows</th><th>Bytes</th><th>ms</th><th>Result</th></tr></thead>
<tbody>${meta.exports.map(row => `<tr>${[row.accountType, row.notes, row.rows, row.bytes, row.elapsed, row.phase ? row.status + ' ' + row.phase : row.status].map(cell).join('')}</tr>`).join('')}</tbody></table>` : ''}
<h2>Scheduled load and session checks</h2>
<p>Session checks run once after the measured load. Their timings are single samples.</p>
<p>TTFB measures the final navigation request to first byte. Step P95 includes browser actions and page readiness. Only step P95 determines the timing result.</p>
<table><thead><tr><th>Stage</th><th>Account</th><th>Journey</th><th>Step</th><th>Timed</th><th>Failed</th><th>Skipped</th><th>P50 ms</th><th>P95 ms</th><th>P99 ms</th><th>Max ms</th><th>TTFB P95 ms</th><th>Limit ms</th><th>Result</th></tr></thead>
<tbody>${rows}</tbody></table></body></html>`

  await fs.writeFile(path.join(directory, 'index.html'), html)
}

export async function prnSession(mix, role, env = process.env) {
  if (env.ENVIRONMENT !== 'local') return allocateWithExports(mix, role)
  if (env.LOAD_TEST_PRN_LATENCY) {
    throw new Error('LOAD_TEST_PRN_LATENCY requires Azure stub allocations. Unset it for LOCAL.')
  }
  return null
}

async function main() {
  const url = baseUrl()
  const year = obligationYear()
  const contextMode = browserContextMode()
  const mix = loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' })
  const plan = browserPlan('prn')
  const planned = plan.reduce((total, stage) => total + plannedStarts(stage), 0)
  const p95Thresholds = stepP95Thresholds()
  const accounts = accountsForMix(mix)
  // LOCAL has no load-test allocations: its PRNs live in the real PRN database.
  const startedAt = new Date().toISOString()

  await fs.rm(RESULTS_DIR, { recursive: true, force: true })
  await fs.mkdir(RESULTS_DIR, { recursive: true })
  console.log(`PRN and obligations load test against ${url} for ${year}: ${mix.directProducerUserCount} DP and ${mix.complianceSchemeUserCount} CSO users, ${planned} scheduled iterations`)

  const exportAccount = accounts.find(account => account.type === 'cso') ?? accounts[0]
  const session = await prnSession(mix, exportAccount.type)
  const prnLatency = session?.prnLatency ?? 'off'
  console.log(`Azure stub PRN latency: ${prnLatency}`)
  const users = session ? usersForAllocations(accounts, session) : usersForSharedAccounts(accounts)
  const budgets = noteBudgets(users, planned)
  const seeded = localPrnDataEnabled()
  if (seeded) {
    const needed = Math.max(...budgets.values())
    // Every tenth generated note is December waste, reserved for Choose year.
    const count = Math.max(prnsPerAccount(), Math.ceil(needed * 10 / 9))
    if (count > 9999) throw new Error('PRN plan exceeds 9999 local notes per account')
    console.log(`LOCAL: adding ${count} PRNs and PERNs awaiting acceptance to each account`)
    await prepareLocalPrns(accounts, { count, year, snapshotPath })
  }

  let browser
  const rows = []
  const failures = []
  const used = new Set()
  let stages
  let organisationCount = 0
  let capacity
  let exports = []

  try {
    browser = await chromium.launch({
      headless: true,
      proxy: process.env.HTTP_PROXY ? { server: process.env.HTTP_PROXY } : undefined
    })
    if (session) {
      exports = await compareExports({
        browser, signIn, account: exportAccount, runId: session.runId, allocations: session.exportAllocations,
        year, url, limit: p95Thresholds.download
      })
      await fs.writeFile(path.join(RESULTS_DIR, 'export-comparison.json'), JSON.stringify(exports, null, 2))
    }
    await preparePools(users, budgets, year)
    organisationCount = new Set(users.map((user) => user.organisationId)).size

    let start
    stages = await runPlan(plan, browserDispatcher(users, async (user, stage, iteration, arrivalIndex, recordRequest) => {
      try {
        used.add(user.index)
        await runIteration(browser, user, url, stage, iteration, arrivalIndex, contextMode, rows, recordRequest)
      } catch (error) {
        const failure = turnFailure(user, stage, arrivalIndex, iteration, rows)
        failures.push(failure)
        console.error(`[${stage} user ${user.index}] ${failure.phase} failed`)
        throw error
      }
    }), { onStart: async () => { start = await runnerSnapshot() } })
    capacity = await reportedCapacity(start, await runnerSnapshot())
    await writePlan(RESULTS_DIR, stages)
    console.log(capacityLabel(capacity))
    const signedIn = users.filter(user => user.storageState)
    if (signedIn.length) {
      const checks = await sessionChecks(browser, signedIn, async user => {
        user.storageState = await signIn(browser, user, url)
      })
      for (const row of checks) rows.push({ stage: 'session', ...row })
    }
  } finally {
    await Promise.all(users.map(user => user.session?.close()))
    await browser?.close().catch(() => {})
    if (seeded) {
      const restored = await restoreLocalPrns(snapshotPath)
      console.log(`LOCAL: generated notes deleted and ${restored} existing notes restored`)
    }
  }

  const downloads = downloadStepNames(journeys)
  const summary = summarise(rows).map(entry => {
    const threshold = thresholdFor(entry.step, p95Thresholds, downloads)
    const status = entry.failed ? 'FAIL' : !entry.count ? 'SKIPPED' : entry.p95 > threshold ? 'FAIL (P95)' : 'PASS'
    return { ...entry, threshold, status }
  })
  const failedSteps = summary.filter(entry => entry.failed)
  const slowSteps = summary.filter(entry => entry.p95 > entry.threshold)
  const failed = exports.some(row => row.status === 'FAIL') || stages.some(stage => stage.missed || stage.failed) || failedSteps.length > 0 || slowSteps.length > 0
  const meta = {
    exports,
    failures,
    thinkTimeMs: thinkBounds(),
    profile: process.env.PROFILE,
    result: failed ? 'FAIL' : 'PASS',
    window: 'Scheduled load through drain, including first sign-in per user and excluding session checks',
    startedAt,
    finishedAt: new Date().toISOString(),
    url,
    year,
    users: mix.directProducerUserCount + mix.complianceSchemeUserCount,
    directProducerUsers: mix.directProducerUserCount,
    complianceSchemeUsers: mix.complianceSchemeUserCount,
    contextMode,
    capacity,
    planned,
    stages,
    organisations: organisationCount,
    slotsUsed: used.size,
    p95Thresholds
  }

  await writeReport(summary, meta, rows, session)

  console.log('\nStep                                   Account  Timed  Failed  Skipped   P50    P95    Max')
  for (const entry of summary) {
    console.log(
      `${entry.stage.padEnd(8)} ${entry.step.padEnd(38)} ${entry.accountType.padEnd(7)} ${String(entry.count).padStart(5)} ${String(entry.failed).padStart(7)} ${String(entry.skipped).padStart(8)} ${String(entry.p50 ?? '—').padStart(6)} ${String(entry.p95 ?? '—').padStart(6)} ${String(entry.max ?? '—').padStart(6)}`
    )
  }

  for (const entry of failedSteps) console.error(`FAILED: ${entry.stage} ${entry.accountType} ${entry.step} failed ${entry.failed} time(s)`)
  for (const entry of slowSteps) console.error(`P95 BREACH: ${entry.stage} ${entry.accountType} ${entry.step} P95 ${entry.p95} ms > ${entry.threshold} ms`)
  if (failed) {
    process.exitCode = 1
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
