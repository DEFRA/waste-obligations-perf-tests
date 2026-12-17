import { trackNavigation, traceLog } from '../lib/response-trace.js'
import { browserDispatcher } from '../lib/browser-arrivals.js'
import { browserContextMode, browserSession } from '../lib/browser-session.js'
import { runnerSnapshot, reportedCapacity, capacityLabel } from '../lib/runner-capacity.js'
import { chromium } from '@playwright/test'
import { browserPlan, runPlan, thinkBounds, thinkTime, writePlan } from '../../../lib/arrival-plan.mjs'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  frontendResults,
  baseUrl,
  csoSteps,
  directProducerSteps,
  frontendUrl,
  obligationYear
} from '../lib/config.js'
import { signInAs } from '../lib/auth.js'
import { cancelExistingDeclarations, completeSubmittedDeclaration, verifySubmittedDeclaration } from '../lib/api-reset.js'
import {
  initialiseLoadTestSession,
  loadTestUserMix,
  loadTestSessionKey,
  loadTestSessionHeaders
} from '../lib/load-test-session.js'
import { writeLoadTestIndex } from '../lib/report-index.js'
import { assertAllocationMembership, readUnsubmitted } from '../../../lib/unsubmitted-polling.mjs'
import { finaliseCombinedJourney, summariseJourneyOutcomes } from '../../../lib/journey-outcome.mjs'
import { runReusableJourneys, eligibleOrganisationIds, assertEquivalentAllocations } from '../../../lib/reusable-journeys.mjs'

const combinedProfile = process.env.PROFILE === 'unsubmitted-journey'

const PARENT_RESULTS_DIR = frontendResults()
const RESULTS_DIR = path.join(PARENT_RESULTS_DIR, 'load-test')

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function measureStep(page, action, expectHeading) {
  const t0 = Date.now()
  let ttfb = null
  let dcl = null
  let load = null

  // Skip redirects; capture TTFB from the final document response only
  const onResponse = (response) => {
    if (
      response.request().isNavigationRequest() &&
      response.status() < 300 &&
      ttfb === null
    ) {
      // Playwright exposes network timing on Request, not Response.
      ttfb = Math.round(response.request().timing().responseStart)
    }
  }
  const onDCL = () => {
    if (dcl === null) dcl = Date.now() - t0
  }
  const onLoad = () => {
    if (load === null) load = Date.now() - t0
  }

  const navigation = trackNavigation(page)
  page.on('response', onResponse)
  page.on('domcontentloaded', onDCL)
  page.on('load', onLoad)

  try {
    await action()
    await page
      .getByRole('heading', { name: expectHeading })
      .waitFor({ timeout: 30_000 })
    const elapsed = Date.now() - t0
    // Fallback: give load event up to 5s if it hasn't fired yet
    if (load === null) {
      await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {
        console.log(
          '[measureStep] load event did not fire within 5s — load metric will be null'
        )
      })
    }
    return { elapsed, ttfb, dcl, load, passed: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Log unexpected errors (non-timeouts) at error level — they may be code defects
    if (!message.includes('Timeout') && !(err.constructor?.name === 'TimeoutError')) {
      console.error(
        `[measureStep] Unexpected error (may be a code defect): ${message}`
      )
    }
    return {
      elapsed: Date.now() - t0,
      ttfb,
      dcl,
      load,
      passed: false,
      ...navigation.trace(),
      error: message
    }
  } finally {
    navigation.stop()
    page.off('response', onResponse)
    page.off('domcontentloaded', onDCL)
    page.off('load', onLoad)
  }
}

const contextMode = combinedProfile ? 'journey' : browserContextMode()

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return null
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1
  return sortedArr[Math.max(0, idx)]
}

function summarise(allTimings) {
  const byStep = {}
  for (const { step, elapsed, passed } of allTimings) {
    if (!byStep[step]) byStep[step] = { pass: [], fail: 0 }
    if (passed) {
      byStep[step].pass.push(elapsed)
    } else {
      byStep[step].fail++
    }
  }

  const rows = []
  for (const [step, { pass, fail }] of Object.entries(byStep)) {
    pass.sort((a, b) => a - b)
    rows.push({
      step,
      pass: pass.length,
      fail,
      min: pass[0] ?? null,
      p50: percentile(pass, 50),
      p95: percentile(pass, 95),
      max: pass[pass.length - 1] ?? null
    })
  }
  return rows
}

function printSummary(rows, concurrency, iterationCount, label) {
  const heading = label ?? `${concurrency} users × ${iterationCount} iteration${iterationCount === 1 ? '' : 's'}`
  console.log(`\n=== LOAD TEST SUMMARY — ${heading} ===\n`)
  const header =
    'Step                   Pass  Fail  Min(ms)  P50(ms)  P95(ms)  Max(ms)'
  console.log(header)
  console.log('-'.repeat(header.length))
  for (const r of rows) {
    const fmt = (v) => (v == null ? '—' : String(v)).padStart(7)
    const stepCol = r.step.padEnd(22)
    const passCol = String(r.pass).padStart(5)
    const failCol = String(r.fail).padStart(5)
    console.log(
      `${stepCol}  ${passCol} ${failCol} ${fmt(r.min)} ${fmt(r.p50)} ${fmt(r.p95)} ${fmt(r.max)}`
    )
  }
  console.log()
}

function readP95Threshold(name, defaultValue) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return defaultValue
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number, got '${raw}'`)
  }
  return n
}

function computeJourneyTotalsByType(users, journeyIdField) {
  const totalsByType = { dp: [], cso: [] }
  for (const user of users) {
    const bucket = totalsByType[user.accountType]
    if (!bucket) continue
    const byJourney = new Map()
    for (const t of user.timings) {
      const id = t[journeyIdField]
      const entry = byJourney.get(id) ?? { total: 0, allPassed: true }
      if (!t.passed) entry.allPassed = false
      entry.total += t.elapsed
      byJourney.set(id, entry)
    }
    for (const entry of byJourney.values()) {
      if (entry.allPassed) bucket.push(entry.total)
    }
  }
  return totalsByType
}

// Sum only fully passing journeys. Individual step P95s are diagnostic.
export function journeyGates(users, journeyIdField, thresholds, stage = 'run') {
  const totals = computeJourneyTotalsByType(users, journeyIdField)
  return Object.entries(totals).map(([accountType, samples]) => {
    const count = samples.length
    const p95 = count ? percentile(samples.sort((a, b) => a - b), 95) : null
    const threshold = thresholds[accountType]
    const status = !count ? 'SKIPPED' : p95 > threshold ? 'FAIL' : 'PASS'
    console.log(`${stage} ${accountType} journey P95 ${p95 ?? '—'} ms, limit ${threshold} ms (n=${count}) ${status}`)
    return { stage, accountType, count, p95, threshold, status }
  })
}

export function stageGates(users, stage, thresholds) {
  return journeyGates(users.map(user => ({
    accountType: user.accountType,
    timings: user.timings.filter(timing => timing.stage === stage && !timing.journeyFailed)
  })), 'journeyIndex', thresholds, stage)
}

async function authenticate(browser, url, credentials) {
  let authCtx
  try {
    authCtx = await browser.newContext({
      baseURL: url,
      ignoreHTTPSErrors: true
    })
    const authPage = await authCtx.newPage()
    await signInAs(authPage, credentials)
    const storageState = await authCtx.storageState()
    if (!storageState.cookies?.length) {
      throw new Error(
        `signInAs(${credentials.orgId}) completed but storageState has no cookies — ` +
          'the B2C session was not established. Check credentials and B2C configuration.'
      )
    }
    return storageState
  } finally {
    try {
      await authCtx?.close()
    } catch (closeErr) {
      console.error(`authCtx.close() failed: ${closeErr.message}`)
    }
  }
}

async function cancelDeclarations(organisationId, type, year, restoration = 'cancel') {
  try {
    return await cancelExistingDeclarations(organisationId, year, restoration)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(
      `Declaration cancellation failed for ${type} organisation ${organisationId}: ${message}`
    )
  }
}

// Combined polling has its own deadlines and concurrency budget.
export function pauseBetweenSteps(profile, pause = thinkTime) {
  if (profile !== 'unsubmitted-journey') return pause()
}

// Each scheduled journey owns its slot through declaration cleanup.
async function runJourney(browser, slot, url, runId, year, journeyIndex, stage, recordRequest) {
  const { account, index: slotIndex } = slot
  const { allocation, storageState, type: accountType } = account
  const { organisationId, userIndex } = allocation
  const isComplianceScheme = accountType === 'cso'
  const steps = isComplianceScheme ? csoSteps : directProducerSteps
  const startPath = isComplianceScheme
    ? frontendUrl(`/cso/${organisationId}/compliance/statement?year=${year}`)
    : frontendUrl(`/producer/${organisationId}/compliance/certificate?year=${year}`)

  const timings = []
  let journeyFailed = false
  let cancelledDeclarationCount = 0
  let fatalError
  let outcome
  try {
    slot.session ??= browserSession(browser, {
      storageState,
      baseURL: url,
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 720 },
      extraHTTPHeaders: loadTestSessionHeaders(runId, userIndex)
    }, contextMode)
    await slot.session.visit(async page => {
      for (const step of steps) {
        if (step !== steps[0]) await pauseBetweenSteps(process.env.PROFILE)
        const action =
          step === steps[0]
            ? () => page.goto(startPath)
            : () => step.enter(page)

        const result = await measureStep(page, action, step.expectHeading)
        timings.push({ journeyIndex, stage, iteration: 1, step: step.name, ...result })

        if (result.passed) {
          console.log(
            `[slot ${slotIndex} (${accountType}) journey ${journeyIndex}] ${step.name} ${result.elapsed}ms ✓`
          )
        } else {
          console.log(
            `[slot ${slotIndex} (${accountType}) journey ${journeyIndex}] ${step.name} FAILED${traceLog(result)} — ${result.error?.split('\n')[0]}`
          )
          journeyFailed = true
          break
        }
      }
      return timings
    }, recordRequest)
  } catch (error) {
    journeyFailed = true
    fatalError = error.message
    console.error(`[slot ${slotIndex}] ${fatalError}`)
  } finally {
    if (combinedProfile) {
      outcome = await finaliseCombinedJourney({
        failed: journeyFailed,
        verifySubmitted: () => verifySubmittedDeclaration(organisationId, year),
        assertMembership: expected => assertAllocationMembership(allocation, year, expected),
        complete: status => completeSubmittedDeclaration(organisationId, year, status),
        cancel: () => cancelDeclarations(organisationId, accountType, year)
      })
      journeyFailed = outcome.failed
      cancelledDeclarationCount = outcome.cancelledDeclarations
      fatalError = [fatalError, outcome.error].filter(Boolean).join('; ') || undefined
    } else {
      try {
        cancelledDeclarationCount = await cancelDeclarations(organisationId, accountType, year)
      } catch (error) {
        journeyFailed = true
        fatalError = error.message
        console.error(`[slot ${slotIndex}] ${fatalError}`)
        // A successful page journey can still fail during declaration cleanup.
        await slot.session?.close()
      }
    }
  }

  const result = { stage, timings, journeyFailed, cancelledDeclarationCount, fatalError }
  if (!combinedProfile) return result
  return {
    ...result,
    userIndex: slotIndex,
    loadTestUserIndex: userIndex,
    loadTestSessionKey: loadTestSessionKey(runId, userIndex),
    accountType,
    iterationsRequested: 1,
    iterationsCompleted: timings.length === steps.length && timings.every(t => t.passed) ? 1 : 0,
    startDelayMilliseconds: 0,
    organisationId,
    operatorOrganisationId: allocation.operatorOrganisationId,
    organisationName: allocation.organisationName,
    complianceSchemeName: allocation.complianceSchemeName,
    restorationMode: 'cancel',
    persistedOutcomeStatus: outcome.persistedOutcomeStatus,
    cleanupCancelledDeclarationCount: outcome.cleanupCancelledDeclarations
  }
}

async function runDispatcher(browser, accounts, url, runId, year, plan) {
  if (!accounts.length) throw new Error('runDispatcher: accounts array empty')
  const pool = accounts.map((account, index) => ({
    account, index, journeys: [], totalCancelled: 0
  }))
  const dispatch = browserDispatcher(pool, async (slot, stage, iteration, index, recordRequest) => {
    const result = await runJourney(browser, slot, url, runId, year, index + 1, stage, recordRequest)
    if (result.journeyFailed) {
      for (const timing of result.timings) timing.journeyFailed = true
    }
    slot.journeys.push(result)
    slot.totalCancelled += result.cancelledDeclarationCount
    if (result.journeyFailed) throw new Error('CSoC journey failed')
  })
  try {
    let start
    const stats = await runPlan(plan, dispatch, { onStart: async () => { start = await runnerSnapshot() } })
    return { pool, stats, measured: await reportedCapacity(start, await runnerSnapshot()) }
  } finally {
    await Promise.all(pool.map(slot => slot.session?.close()))
  }
}

async function main() {
  const dpEmail = process.env.EPR_USER_EMAIL
  const dpPassword = process.env.EPR_USER_PASSWORD
  const dpOrgId = process.env.EPR_ORG_ID
  const csoEmail = process.env.EPR_CSO_USER_EMAIL
  const csoPassword = process.env.EPR_CSO_USER_PASSWORD
  const csoOrgId = process.env.WASTE_OBLIGATION_CSO_ORG_ID
  const plan = combinedProfile ? null : browserPlan('csoc')
  const journeyP95Thresholds = {
    dp: readP95Threshold('LOAD_TEST_DP_JOURNEY_P95_MS', 3000),
    cso: readP95Threshold('LOAD_TEST_CSO_JOURNEY_P95_MS', 3000)
  }

  const {
    directProducerUserCount: requestedDirectProducerUserCount,
    complianceSchemeUserCount: requestedComplianceSchemeUserCount
  } = loadTestUserMix()

  if (requestedDirectProducerUserCount > 0 && (!dpEmail || !dpPassword)) {
    throw new Error('EPR_USER_EMAIL and EPR_USER_PASSWORD must be set')
  }
  if (requestedDirectProducerUserCount > 0 && !dpOrgId) {
    throw new Error('EPR_ORG_ID must be set')
  }
  if (requestedComplianceSchemeUserCount > 0 && (!csoEmail || !csoPassword)) {
    throw new Error('EPR_CSO_USER_EMAIL and EPR_CSO_USER_PASSWORD must be set')
  }
  if (requestedComplianceSchemeUserCount > 0 && !csoOrgId) {
    throw new Error('WASTE_OBLIGATION_CSO_ORG_ID must be set')
  }

  const url = baseUrl()
  const year = obligationYear()

  await fs.rm(RESULTS_DIR, { recursive: true, force: true })
  await fs.mkdir(RESULTS_DIR, { recursive: true })

  const loadTestSession = await initialiseLoadTestSession()
  const {
    complianceSchemeAllocations,
    complianceSchemeUserCount,
    directProducerAllocations,
    directProducerUserCount,
    runId,
    userCount
  } = loadTestSession

  if (combinedProfile) {
    const manifest = JSON.parse(await fs.readFile(process.env.LOAD_TEST_CATALOGUE_PATH, 'utf8'))
    if (String(manifest.runId).toLowerCase() !== String(runId).toLowerCase()) throw new Error('Frontend session run ID does not match polling catalogue')
    assertEquivalentAllocations([
      ...directProducerAllocations.map(allocation => ({ type: 'dp', allocation })),
      ...complianceSchemeAllocations.map(allocation => ({ type: 'cso', allocation }))
    ], manifest.allocations.slice(0, manifest.initialOrganisationCount))
  }
  const modeLabel = combinedProfile ? 'combined polling' : plan.map(s => `${s.rate}/min for ${s.durationMs}ms`).join(', ')
  console.log(`Load test against ${url} — ${directProducerUserCount} DP, ${complianceSchemeUserCount} CSO — ${modeLabel}`)
  console.log(`Initialised load-test run ${runId}`)

  const proxy = process.env.HTTP_PROXY
    ? { server: process.env.HTTP_PROXY }
    : undefined
  const browser = await chromium.launch({
    headless: true,
    args: ['--ignore-certificate-errors'],
    proxy
  })

  // browser.close() is guaranteed even if auth or the load test throws
  try {
    const accountTypes = [
      directProducerUserCount > 0 ? 'DP' : null,
      complianceSchemeUserCount > 0 ? 'CSO' : null
    ].filter(Boolean)
    console.log(`Authenticating ${accountTypes.join(' and ')} account(s)...`)
    const [dpAuthResult, csoAuthResult] = await Promise.allSettled([
      directProducerUserCount > 0
        ? authenticate(browser, url, {
            email: dpEmail,
            password: dpPassword,
            orgId: dpOrgId,
            journey: 'producer'
          })
        : Promise.resolve(null),
      complianceSchemeUserCount > 0
        ? authenticate(browser, url, {
            email: csoEmail,
            password: csoPassword,
            orgId: csoOrgId,
            journey: 'cso'
          })
        : Promise.resolve(null)
    ])
    const authErrors = [dpAuthResult, csoAuthResult].filter(
      (result) => result.status === 'rejected'
    )
    if (authErrors.length > 0) {
      for (const error of authErrors) console.error(error.reason.message)
      throw new Error('Authentication failed — aborting load test')
    }
    const [dpStorageState, csoStorageState] = [
      dpAuthResult.value,
      csoAuthResult.value
    ]
    console.log('Authentication complete. Starting load test...\n')

    // Interleave DP and CSO round-robin so the dispatcher activates slots in
    // proportion to the requested mix rather than exhausting all DP slots first.
    const dpAccounts = directProducerAllocations.map((allocation) => ({
      type: 'dp',
      allocation,
      storageState: dpStorageState
    }))
    const csoAccounts = complianceSchemeAllocations.map((allocation) => ({
      type: 'cso',
      allocation,
      storageState: csoStorageState
    }))
    const accounts = []
    for (let i = 0; i < Math.max(dpAccounts.length, csoAccounts.length); i++) {
      if (i < dpAccounts.length) accounts.push(dpAccounts[i])
      if (i < csoAccounts.length) accounts.push(csoAccounts[i])
    }

    const runAt = new Date().toISOString()

    let users
    let jsonPayload
    let indexMeta
    let capacity
    let gates = []

    if (combinedProfile) {
      const manifest = JSON.parse(await fs.readFile(process.env.LOAD_TEST_CATALOGUE_PATH, 'utf8'))
      const configuration = manifest.timing
      if (!process.env.LOAD_TEST_READY_FILE || !process.env.LOAD_TEST_START_FILE) throw new Error('Combined profile must run through the root entrypoint startup barrier')
      await fs.writeFile(process.env.LOAD_TEST_READY_FILE, JSON.stringify({ runId, poolSize: accounts.length }))
      let startAt
      const barrierDeadline = Date.now() + 120000
      while (!startAt) {
        try { startAt = Number(await fs.readFile(process.env.LOAD_TEST_START_FILE, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (Date.now() > barrierDeadline) throw new Error('Root did not release the combined workload startup barrier')
        if (!startAt) await delay(100)
      }
      const run = await runReusableJourneys(accounts, configuration, startAt,
        (account, index) => runJourney(browser, { account, index }, url, runId, year, 1), {
          initialOrganisationIds: manifest.initialReadyOrganisationIds,
          read: async deadline => eligibleOrganisationIds(await readUnsubmitted(year, fetch, process.env, {}, deadline), manifest.allocations.slice(0, manifest.initialOrganisationCount), year)
        })
      users = run.users
      const outcomes = summariseJourneyOutcomes(users)
      jsonPayload = { runAt, runId, ...run, outcomes, timing: configuration, initialPoolSize: accounts.length }
      indexMeta = { runAt, concurrency: configuration.journeyConcurrency, iterationsPerUser: 1,
        userStartJitterMilliseconds: 0, orgId: `DP:${dpOrgId ?? 'none'} CSO:${csoOrgId ?? 'none'}`,
        metaLabel: `${configuration.journeyRatePerMinute}/min; ${run.cyclesStarted} cycles over ${run.uniqueOrganisationsStarted} organisations; ${outcomes.cancelled} verified cancellations; ${outcomes.failed} failed; ${run.dataStarvedSlots} data-starved, ${run.saturatedSlots} saturated, ${run.timingMissedSlots} timing misses`, users }
      if (outcomes.failed > 0 || run.missedSlots > 0 || run.discoveryErrors.length > 0 || run.cyclesStarted === 0) process.exitCode = 1
    } else {
      const { pool, stats, measured } = await runDispatcher(browser, accounts, url, runId, year, plan)
      capacity = measured
      writePlan(RESULTS_DIR, stats)
      const ticks = stats.reduce((n, row) => n + row.planned, 0)
      const missedTicks = stats.reduce((n, row) => n + row.missed, 0)
      const completedJourneys = stats.reduce((n, row) => n + row.completed, 0)
      const activeSlots = pool.filter(slot => slot.journeys.length).length
      if (missedTicks || stats.some(row => row.failed)) process.exitCode = 1
      const meanJourneysPerSlot = Math.round(completedJourneys / pool.length) || 1

      users = pool.map((slot) => {
        const failedJourneyCount = slot.journeys.filter((j) => j.journeyFailed).length
        return {
          userIndex: slot.index,
          accountType: slot.account.type,
          organisationId: slot.account.allocation.organisationId,
          operatorOrganisationId: slot.account.allocation.operatorOrganisationId,
          organisationName: slot.account.allocation.organisationName,
          complianceSchemeName: slot.account.allocation.complianceSchemeName,
          cancelledDeclarationCount: slot.totalCancelled,
          journeyCount: slot.journeys.length,
          failedJourneyCount,
          timings: slot.journeys.flatMap((j) => j.timings)
        }
      })

      const allTimings = users.flatMap((u) => u.timings)
      const summaryRows = summarise(allTimings)
      printSummary(
        summaryRows,
        activeSlots,
        meanJourneysPerSlot,
        `dispatcher ${modeLabel} · ${activeSlots} slots used (${pool.length} available) · ${completedJourneys} journeys · ${missedTicks} missed ticks`
      )

      const failedJourneys = users.reduce((sum, u) => sum + u.failedJourneyCount, 0)
      if (failedJourneys > 0) {
        console.error(`\n${failedJourneys} journey failure(s) recorded`)
        process.exitCode = 1
      }
      const failedSteps = summaryRows.filter((row) => row.fail > 0)
      if (failedSteps.length > 0) {
        console.error(`Failures on steps: ${failedSteps.map((r) => r.step).join(', ')}`)
        process.exitCode = 1
      }
      gates = stats.flatMap(({ name }) => stageGates(users, name, journeyP95Thresholds))

      jsonPayload = {
        runAt,
        runId,
        mode: 'dispatcher',
        stages: stats,
        ratePerMinute: plan.length === 1 ? plan[0].rate : null,
        durationMs: plan.reduce((n, stage) => n + stage.durationMs, 0),
        poolSize: pool.length,
        directProducerUserCount,
        complianceSchemeUserCount,
        ticks,
        missedTicks,
        completedJourneys,
        peakActiveSlots: Math.max(...stats.map(row => row.peak)),
        slotsUsed: activeSlots,
        slots: pool.filter((slot) => slot.journeys.length).map((slot) => ({
          slotIndex: slot.index,
          accountType: slot.account.type,
          organisationId: slot.account.allocation.organisationId,
          organisationName: slot.account.allocation.organisationName,
          complianceSchemeName: slot.account.allocation.complianceSchemeName,
          journeyCount: slot.journeys.length,
          failedJourneyCount: slot.journeys.filter((j) => j.journeyFailed).length,
          cancelledDeclarationCount: slot.totalCancelled,
          journeys: slot.journeys
        }))
      }
      indexMeta = {
        runAt,
        concurrency: activeSlots,
        iterationsPerUser: meanJourneysPerSlot,
        userStartJitterMilliseconds: 0,
        orgId: `DP:${dpOrgId ?? 'none'} CSO:${csoOrgId ?? 'none'}`,
        metaLabel: `dispatcher · ${modeLabel} · ${activeSlots} of ${pool.length} slots used · ${completedJourneys} journeys · ${missedTicks} missed ticks`,
        users
      }
    }

    if (!combinedProfile) {
      if (gates.some(gate => gate.status === 'FAIL')) process.exitCode = 1
      const evidence = {
        gates, capacity, thinkTimeMs: thinkBounds(), result: process.exitCode ? 'FAIL' : 'PASS',
        window: `Scheduled load through drain, after sign-in per active account type · pauses ${thinkBounds().min}–${thinkBounds().max} ms`
      }
      Object.assign(jsonPayload, evidence)
      Object.assign(indexMeta, evidence, { capacityText: capacityLabel(capacity) })
    }
    jsonPayload.contextMode = contextMode
    indexMeta.contextMode = contextMode
    const outPath = path.join(
      RESULTS_DIR,
      `load-test-${runAt.replace(/[:.]/g, '-')}.json`
    )
    await fs.writeFile(outPath, JSON.stringify(jsonPayload, null, 2))
    console.log(`Raw results written to ${outPath}`)

    await writeLoadTestIndex(PARENT_RESULTS_DIR, RESULTS_DIR, indexMeta)
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
