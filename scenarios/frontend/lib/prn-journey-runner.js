import { trackNavigation } from './response-trace.js'
import { traceFields } from '../../../lib/cdp-trace.mjs'
// Runs the PRN and obligations journeys in a signed-in page, timing each step
// as the CSoC load test does: elapsed from the action to the page being ready,
// plus TTFB of the final document, DOMContentLoaded and load.

const READY_TIMEOUT_MS = 30_000

export async function measurePageStep(page, step, ctx) {
  const t0 = Date.now()
  let ttfb = null
  let dcl = null
  let load = null

  const onResponse = (response) => {
    // A step may open a form and then navigate again when it is submitted.
    const request = response.request()
    if (request.isNavigationRequest() && response.status() < 300 && request.frame() === page.mainFrame()) {
      ttfb = Math.round(request.timing().responseStart)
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
    await step.enter(page, ctx)
    await step.ready(page, ctx).first().waitFor({ timeout: READY_TIMEOUT_MS })
    const elapsed = Date.now() - t0

    if (step.verify) {
      await step.verify(page, ctx)
    }
    if (step.offered) {
      const reason = await step.offered(page, ctx)
      if (reason) {
        return { elapsed: null, ttfb: null, dcl: null, load: null, passed: true, skipped: reason }
      }
    }
    if (load === null) {
      await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {})
    }

    return { elapsed, ttfb, dcl, load, passed: true }
  } catch (error) {
    return {
      elapsed: Date.now() - t0,
      ttfb,
      dcl,
      load,
      passed: false,
      ...navigation.trace(),
      error: error instanceof Error ? error.message.split('\n')[0] : String(error)
    }
  } finally {
    navigation.stop()
    page.off('response', onResponse)
    page.off('domcontentloaded', onDCL)
    page.off('load', onLoad)
  }
}

export async function measureRequestStep(page, step, ctx) {
  const t0 = Date.now()

  try {
    // CSV downloads use page.request, which does not emit page request events.
    if (step.download) ctx?.recordRequest?.()
    const detail = await step.fetch(page, ctx)
    return { elapsed: Date.now() - t0, ttfb: null, dcl: null, load: null, passed: true, ...detail }
  } catch (error) {
    return {
      elapsed: Date.now() - t0,
      ttfb: null,
      dcl: null,
      load: null,
      passed: false,
      ...traceFields(error ?? {}),
      error: error instanceof Error ? error.message.split('\n')[0] : String(error)
    }
  }
}

export function measureStep(page, step, ctx) {
  return step.fetch ? measureRequestStep(page, step, ctx) : measurePageStep(page, step, ctx)
}

// Runs one journey: its setup, then each step until one fails. Returns a row
// per step, including the steps not reached after a failure.
export async function runJourney(page, journey, ctx, pause) {
  const rows = []

  try {
    await journey.setup?.(page, ctx)
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
    const setup = { journey: journey.name, step: 'setup', passed: false, error: `Setup failed: ${message}` }
    const skipped = journey.steps.map(step => ({
      journey: journey.name, step: step.name, passed: false, skipped: 'Not reached after setup failed'
    }))
    return [setup, ...skipped]
  }

  for (const [index, step] of journey.steps.entries()) {
    if (index > 0 && pause) await pause()
    const reason = step.skipWhen?.(ctx)
    const result = reason ? { passed: true, skipped: reason } : await measureStep(page, step, ctx)
    rows.push({ journey: journey.name, step: step.name, ...result })

    if (result.skipped && journey.stopOnSkip) {
      for (const remaining of journey.steps.slice(index + 1)) {
        rows.push({ journey: journey.name, step: remaining.name, passed: true, skipped: result.skipped })
      }
      break
    }
    if (!result.passed) {
      for (const notReached of journey.steps.slice(index + 1)) {
        rows.push({
          journey: journey.name,
          step: notReached.name,
          passed: false,
          skipped: `Not reached: ${step.name} failed`
        })
      }
      break
    }
  }

  return rows
}
