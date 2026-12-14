import { frontendUrl } from './config.js'
import { measureStep } from './prn-journey-runner.js'

const cookies = {
  name: 'cookies',
  enter: async page => {
    await page.goto(frontendUrl('/cookies'))
    const decline = page.locator('input[name="analytics"][value="false"]')
    if (await decline.count()) {
      await decline.check()
      await Promise.all([
        page.waitForURL(url => url.searchParams.get('updated') === 'true'),
        page.getByRole('button', { name: 'Save cookie settings', exact: true }).click()
      ])
    }
  },
  ready: page => page.getByRole('heading', { name: 'Cookies', exact: true })
}

function endSession(name, destination) {
  return {
    name,
    fetch: async page => {
      const url = frontendUrl(`/${name}`)
      // Stop at the frontend boundary. Never load the identity provider's logout URL.
      const response = await page.request.get(url, { maxRedirects: 0 })
      try {
        const location = response.headers().location
        if (response.status() !== 302 || !location || !destination.test(new URL(location, url).pathname)) {
          throw new Error(`Unexpected ${name} redirect (HTTP ${response.status()})`)
        }
      } finally {
        await response.dispose()
      }
    }
  }
}

// End two distinct sessions only after all users finish. Single-user runs
// need a fresh sign-in for the second action because sign-out invalidates the first.
export async function sessionChecks(browser, [first, second], signIn) {
  const rows = []
  async function check(user, step, fresh = false) {
    const label = { user: user.index, accountType: user.account.type, journey: 'session', step: step.name }
    let context
    try {
      if (fresh) await signIn(user)
      context = await browser.newContext({
        storageState: user.storageState, extraHTTPHeaders: user.headers, ignoreHTTPSErrors: true
      })
      rows.push({ ...label, ...await measureStep(await context.newPage(), step) })
    } catch (error) {
      rows.push({ ...label, passed: false, error: error.message.split('\n')[0] })
    } finally {
      await context?.close()
    }
  }
  await check(first, cookies)
  await check(first, endSession('sign-out', /\/(Account\/ClearSession|logout|signed-out)\/?$/i))
  await check(second ?? { ...first }, endSession('clear-session', /\/(Account\/SignIn|signed-out)\/?$/i), !second)
  return rows
}
