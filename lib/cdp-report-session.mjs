import { createRequire } from 'node:module'

const portal = 'https://portal.cdp-int.defra.cloud'
const suite = 'waste-obligations-perf-tests'
const reports = 'https://cdp-test-reports.management.cdp-int.defra.cloud/perf-test/' + suite + '/'

export function runId(input) {
  const url = new URL(input)
  const match = url.pathname.match(/^\/test-suites\/(?:waste-obligations-perf-tests\/runs|(?:test-results\/perf-test\/[^/]+|report\/perf-test)\/waste-obligations-perf-tests)\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:\/index\.html|\/)?$/i)
  if (url.origin !== portal || url.username || url.password || !match) {
    throw new Error('Expected a CDP waste-obligations-perf-tests run or perf-test report URL')
  }
  return match[1].toLowerCase()
}

export const reportRoot = id => reports + id + '/'

async function launchBrowser() {
  const require = createRequire(new URL('../scenarios/frontend/package.json', import.meta.url))
  try {
    return await require('playwright').chromium.launch({ headless: false })
  } catch {
    throw new Error('Cannot open Chromium. Run npm ci in scenarios/frontend, then npx playwright install chromium there. A desktop session is required.')
  }
}

async function openReport(page, id) {
  const run = portal + '/test-suites/' + suite + '/runs/' + id
  const response = await page.goto(run)
  if (!response?.ok()) throw new Error('Cannot open CDP run ' + id + '. Check the VPN and portal access.')
  const link = page.locator('a[href^="/test-suites/test-results/perf-test/"][href$="/' + id + '/index.html"]').first()
  const href = await link.getAttribute('href', { timeout: 5000 }).catch(() => null)
  if (!href) throw new Error('No results link for ' + id + '. Check that the run has finished and published its results.')
  const url = new URL(href, portal)
  if (runId(url) !== id) throw new Error('Unexpected CDP results link')
  const result = await page.goto(url.href)
  if (result?.status() === 401 && page.url() === url.href) {
    console.error('Sign in to CDP in the Chromium window. The comparison will resume automatically.')
    await page.locator('a[href="/login"]').first().click()
  } else if (!result?.ok()) {
    throw new Error('Cannot open the CDP report for ' + id + '. Check portal access.')
  }
  const frame = page.locator('iframe[src="' + reportRoot(id) + 'index.html"]')
  await frame.waitFor({ state: 'attached', timeout: 300000 }).catch(() => {
    throw new Error('Could not open the report for ' + id + '. Check CDP sign-in and report access.')
  })
}

// The portal grants access to one run at a time. Finish all requests for
// that run before navigating to the next report in the same session.
export async function readReports(ids, download, launch = launchBrowser) {
  const browser = await launch()
  try {
    const page = await browser.newPage()
    const request = async url => {
      const response = await page.request.get(url, { maxRedirects: 0, timeout: 45000 })
      try {
        return new Response(await response.body(), { status: response.status() })
      } finally {
        await response.dispose()
      }
    }
    const results = []
    for (const id of ids) {
      await openReport(page, id)
      results.push(await download(id, request))
    }
    return results
  } finally {
    await browser.close()
  }
}
