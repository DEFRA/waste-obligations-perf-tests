// Each virtual user owns its context. Discard it after a failure so a
// broken page or a half-finished form cannot affect the next journey.
export function browserContextMode(value = process.env.LOAD_TEST_BROWSER_CONTEXT_MODE ?? 'journey') {
  if (value !== 'journey' && value !== 'user') {
    throw new Error('LOAD_TEST_BROWSER_CONTEXT_MODE must be journey or user')
  }
  return value
}

export async function runBrowserJourneys(browser, options, mode, iterations, journeys, run) {
  let context
  let page
  const rows = []
  async function close() {
    await context?.close().catch(() => {})
    context = undefined
    page = undefined
  }

  try {
    for (let iteration = 1; iteration <= iterations; iteration++) {
      for (const journey of journeys) {
        context ??= await browser.newContext(options)
        page ??= await context.newPage()
        const results = await run(page, journey, iteration)
        rows.push(...results)
        if (mode === 'journey' || results.some((row) => !row.passed && !row.skipped)) {
          await close()
        }
      }
    }
    return rows
  } finally {
    await close()
  }
}
