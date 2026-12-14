// Browser load test of the Accept & Reject PRNs and Manage Obligations pages.
// LOAD_TEST_PRN_USER_COUNT virtual users (LOAD_TEST_CSO_PERCENTAGE of them
// compliance scheme users) each sign in once with their own session, then run
// every journey LOAD_TEST_PRN_USER_ITERATIONS times, concurrently with the others.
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

import { chromium } from '@playwright/test'
import { randomInt } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { baseUrl, obligationYear } from '../lib/config.js'
import { signInAt } from '../lib/auth.js'
import { journeys, journeyForIteration, journeyContext, signInTarget } from '../lib/prn-obligations-steps.js'
import { sessionChecks } from '../lib/prn-session-checks.js'
import { runJourney } from '../lib/prn-journey-runner.js'
import { browserContextMode, runBrowserJourneys } from '../lib/browser-session.js'
import { runnerSnapshot, reportedCapacity, capacityLabel } from '../lib/runner-capacity.js'
import { PrnPool } from '../lib/prn-pool.js'
import { downloadStepNames, stepP95Thresholds, thresholdFor } from '../lib/step-thresholds.js'
import { localPrnDataEnabled, prepareLocalPrns, prnsPerAccount, restoreLocalPrns } from '../lib/local-prn-data.js'
import {
  initialiseLoadTestSession,
  loadTestSessionHeaders,
  loadTestUserIterations,
  loadTestUserMix,
  loadTestUserStartJitterMilliseconds
} from '../lib/load-test-session.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RESULTS_DIR = path.resolve(__dirname, '..', 'results', 'prn-obligations-load')
const SIGN_IN_CONCURRENCY = 5
// Each allocated organisation's pool is read from the API before the run.
const POOL_LOAD_CONCURRENCY = 5

// Notes each iteration of every journey uses: accept 1, reject 1, accept selected 2.
const NOTES_PER_ITERATION = 4

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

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

function startDelay(jitter) {
  return jitter > 0 ? randomInt(0, jitter + 1) : 0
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
async function usersForAllocations(accounts, mix, { year, iterationCount, jitter }) {
  const { runId, directProducerAllocations, complianceSchemeAllocations } = await initialiseLoadTestSession({ mix })
  console.log(`Initialised load-test run ${runId}`)

  const accountByType = new Map(accounts.map((account) => [account.type, account]))
  const allocated = [
    ...directProducerAllocations.map((allocation) => ({ account: accountByType.get('dp'), allocation })),
    ...complianceSchemeAllocations.map((allocation) => ({ account: accountByType.get('cso'), allocation }))
  ].map((entry, position) => ({ ...entry, index: position + 1 }))
  const needed = iterationCount * NOTES_PER_ITERATION

  return mapLimited(allocated, POOL_LOAD_CONCURRENCY, async ({ account, allocation, index }) => {
    const { organisationId, userIndex } = allocation
    const pool = await PrnPool.load(organisationId, year)
    checkPoolSize(`${account.label} ${organisationId}`, pool, needed)
    const user = {
      index,
      account,
      organisationId,
      headers: loadTestSessionHeaders(runId, userIndex),
      pool,
      startDelayMilliseconds: startDelay(jitter)
    }
    console.log(`[user ${user.index} (${account.type})] X-EPR-Load-Test-Session=${runId}:${userIndex} -> organisation ${organisationId}`)
    return user
  })
}

// LOCAL: every user of an account works on that account's one organisation.
async function usersForSharedAccounts(accounts, { year, iterationCount, jitter }) {
  const users = []

  for (const account of accounts) {
    const pool = await PrnPool.load(account.organisationId, year)
    checkPoolSize(account.label, pool, account.userCount * iterationCount * NOTES_PER_ITERATION)
    for (let n = 0; n < account.userCount; n++) {
      users.push({
        index: users.length + 1,
        account,
        organisationId: account.organisationId,
        headers: undefined,
        pool,
        startDelayMilliseconds: startDelay(jitter)
      })
    }
  }

  return users
}

// Each virtual user signs in once in its own context: the multi-select
// journey keeps its selection in the session, so users can't share one.
async function signInUsers(browser, users, url) {
  const queue = [...users]

  async function worker() {
    for (let user = queue.shift(); user; user = queue.shift()) {
      const context = await browser.newContext({
        baseURL: url,
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 720 }
      })
      const page = await context.newPage()
      const target = signInTarget(user.account.journey, user.account.organisationId)
      await signInAt(page, { email: user.account.email, password: user.account.password, ...target })
      await page.close()
      user.storageState = await context.storageState()
      await context.close()
      console.log(`[user ${user.index} (${user.account.type})] signed in`)
    }
  }

  await Promise.all(Array.from({ length: Math.min(SIGN_IN_CONCURRENCY, users.length) }, worker))
}

async function runUser(browser, user, url, iterationCount, mode) {
  if (user.startDelayMilliseconds > 0) {
    await delay(user.startDelayMilliseconds)
  }
  const options = {
    storageState: user.storageState,
    baseURL: url,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 720 },
    extraHTTPHeaders: user.headers
  }
  return runBrowserJourneys(browser, options, mode, iterationCount, journeys, async (page, journey, iteration) => {
    const ctx = journeyContext(user.account.journey, user.organisationId, user.pool)
    const selected = journeyForIteration(journey, user.index, iteration, iterationCount)
    const rows = await runJourney(page, selected, ctx)
    return rows.map(row => {
      const outcome = row.skipped ? `SKIPPED (${row.skipped})` : row.passed ? `${row.elapsed}ms ✓` : `FAILED — ${row.error}`
      console.log(`[user ${user.index} (${user.account.type}) iteration ${iteration}/${iterationCount}] ${row.step} ${outcome}`)
      return { user: user.index, accountType: user.account.type, iteration, ...row }
    })
  })
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

export function summarise(rows) {
  const byStep = new Map()

  for (const row of rows) {
    const key = `${row.accountType}|${row.journey}|${row.step}`
    const entry = byStep.get(key) ?? {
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

async function writeReport(summary, meta) {
  const cell = (value) => `<td>${value == null ? '—' : escapeHtml(value)}</td>`
  const rows = summary
    .map((entry) => {
      const { status } = entry
      return `<tr>${cell(entry.accountType)}${cell(entry.journey)}${cell(entry.step)}${cell(entry.count)}${cell(entry.failed)}${cell(entry.skipped ? `${entry.skipped}: ${entry.skipReason}` : 0)}${cell(entry.p50)}${cell(entry.p95)}${cell(entry.p99)}${cell(entry.max)}${cell(entry.ttfbP95)}${cell(entry.threshold)}${cell(status)}</tr>`
    })
    .join('\n')

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PRN and obligations load test</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:24px}table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}th{background:#f3f3f3}</style></head>
<body><h1>Accept &amp; Reject PRNs and Manage Obligations: browser load test</h1>
<p>${escapeHtml(meta.startedAt)} to ${escapeHtml(meta.finishedAt)} · ${escapeHtml(meta.url)} · year ${meta.year} · ${meta.users} users (${meta.directProducerUsers} DP, ${meta.complianceSchemeUsers} CSO) · ${meta.organisations} organisation(s) · ${meta.iterations} iteration(s) each · step P95 threshold ${meta.p95Thresholds.page} ms, downloads ${meta.p95Thresholds.download} ms</p>
<p><a href="load-test-results.json" download>Download PRN journey stats and timings (JSON)</a></p>
<p>Browser load result <strong>${meta.result}</strong> · ${escapeHtml(meta.window)}</p>
<p>Browser context per ${escapeHtml(meta.contextMode)} · ${escapeHtml(capacityLabel(meta.capacity))}</p>
<p>Session checks run once after the measured load. Their timings are single samples.</p>
<p>TTFB measures the final navigation request to first byte. Step P95 includes browser actions and page readiness. Only step P95 determines the timing result.</p>
<table><thead><tr><th>Account</th><th>Journey</th><th>Step</th><th>Timed</th><th>Failed</th><th>Skipped</th><th>P50 ms</th><th>P95 ms</th><th>P99 ms</th><th>Max ms</th><th>TTFB P95 ms</th><th>Limit ms</th><th>Result</th></tr></thead>
<tbody>${rows}</tbody></table></body></html>`

  await fs.writeFile(path.join(RESULTS_DIR, 'index.html'), html)
}

async function main() {
  const url = baseUrl()
  const year = obligationYear()
  // Its own user count and iterations: the shared LOAD_TEST_USER_* values are
  // sized for the CSoC test's paced run, far beyond the notes this test has.
  const contextMode = browserContextMode()
  const mix = loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' })
  const iterationCount = loadTestUserIterations({ variable: 'LOAD_TEST_PRN_USER_ITERATIONS' })
  const jitter = loadTestUserStartJitterMilliseconds()
  const p95Thresholds = stepP95Thresholds()
  const accounts = accountsForMix(mix)
  // LOCAL has no load-test allocations: its PRNs live in the real PRN database.
  const perOrganisation = process.env.ENVIRONMENT !== 'local'
  const snapshotPath = path.join(RESULTS_DIR, 'local-prn-snapshot.json')
  const startedAt = new Date().toISOString()

  await fs.rm(RESULTS_DIR, { recursive: true, force: true })
  await fs.mkdir(RESULTS_DIR, { recursive: true })
  console.log(`PRN and obligations load test against ${url} for ${year}: ${mix.directProducerUserCount} DP and ${mix.complianceSchemeUserCount} CSO users, ${iterationCount} iteration(s) each`)

  const seeded = localPrnDataEnabled()
  if (seeded) {
    const needed = Math.max(...accounts.map((account) => account.userCount)) * iterationCount * NOTES_PER_ITERATION
    const count = Math.max(prnsPerAccount(), needed)
    console.log(`LOCAL: adding ${count} PRNs and PERNs awaiting acceptance to each account`)
    await prepareLocalPrns(accounts, { count, year, snapshotPath })
  }

  const browser = await chromium.launch({
    headless: true,
    proxy: process.env.HTTP_PROXY ? { server: process.env.HTTP_PROXY } : undefined
  })
  let rows = []
  let organisationCount = 0
  let capacity

  try {
    const users = perOrganisation
      ? await usersForAllocations(accounts, mix, { year, iterationCount, jitter })
      : await usersForSharedAccounts(accounts, { year, iterationCount, jitter })
    organisationCount = new Set(users.map((user) => user.organisationId)).size

    await signInUsers(browser, users, url)
    const start = await runnerSnapshot()
    const perUser = await Promise.all(users.map((user) => runUser(browser, user, url, iterationCount, contextMode)))
    capacity = await reportedCapacity(start, await runnerSnapshot())
    console.log(capacityLabel(capacity))
    rows = perUser.flat()
    rows.push(...await sessionChecks(browser, users, user => signInUsers(browser, [user], url)))
  } finally {
    await browser.close().catch(() => {})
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
  const failed = failedSteps.length > 0 || slowSteps.length > 0
  const meta = {
    result: failed ? 'FAIL' : 'PASS',
    window: 'Browser load through drain, after sign-in per user and excluding session checks',
    startedAt,
    finishedAt: new Date().toISOString(),
    url,
    year,
    users: mix.directProducerUserCount + mix.complianceSchemeUserCount,
    directProducerUsers: mix.directProducerUserCount,
    complianceSchemeUsers: mix.complianceSchemeUserCount,
    contextMode,
    capacity,
    iterations: iterationCount,
    userStartJitterMilliseconds: jitter,
    organisations: organisationCount,
    p95Thresholds
  }

  await fs.writeFile(path.join(RESULTS_DIR, 'load-test-results.json'), JSON.stringify({ meta, summary, rows }, null, 2))
  await writeReport(summary, meta)

  console.log('\nStep                                   Account  Timed  Failed  Skipped   P50    P95    Max')
  for (const entry of summary) {
    console.log(
      `${entry.step.padEnd(38)} ${entry.accountType.padEnd(7)} ${String(entry.count).padStart(5)} ${String(entry.failed).padStart(7)} ${String(entry.skipped).padStart(8)} ${String(entry.p50 ?? '—').padStart(6)} ${String(entry.p95 ?? '—').padStart(6)} ${String(entry.max ?? '—').padStart(6)}`
    )
  }

  for (const entry of failedSteps) console.error(`FAILED: ${entry.accountType} ${entry.step} failed ${entry.failed} time(s)`)
  for (const entry of slowSteps) console.error(`P95 BREACH: ${entry.accountType} ${entry.step} P95 ${entry.p95} ms > ${entry.threshold} ms`)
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
