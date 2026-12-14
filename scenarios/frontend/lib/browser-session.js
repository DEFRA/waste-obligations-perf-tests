// Each virtual user owns its context. Discard it after a failure so a
// broken page or a half-finished form cannot affect the next journey.
export function browserContextMode(value = process.env.LOAD_TEST_BROWSER_CONTEXT_MODE ?? 'journey') {
  if (value !== 'journey' && value !== 'user') {
    throw new Error('LOAD_TEST_BROWSER_CONTEXT_MODE must be journey or user')
  }
  return value
}

export function browserSession(browser, options, mode) {
  let context
  let page
  async function close() {
    await context?.close().catch(error => console.warn('Browser context cleanup failed', error.message))
    context = undefined
    page = undefined
  }

  async function visit(run) {
    let success = false
    try {
      context ??= await browser.newContext(options)
      page ??= await context.newPage()
      const rows = await run(page)
      success = rows.every(row => row.passed || row.skipped)
      return rows
    } finally {
      if (mode === 'journey' || !success) await close()
    }
  }

  return { visit, close }
}

export async function runBrowserJourneys(browser, options, mode, iterations, journeys, run) {
  const session = browserSession(browser, options, mode)
  const rows = []
  try {
    for (let iteration = 1; iteration <= iterations; iteration++) {
      for (const journey of journeys) {
        rows.push(...await session.visit(page => run(page, journey, iteration)))
      }
    }
    return rows
  } finally {
    await session.close()
  }
}
