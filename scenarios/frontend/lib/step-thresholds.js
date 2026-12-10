// P95 limits for the browser load test's steps, after the team's
// non-functional requirements: a page step must stay under
// LOAD_TEST_PRN_STEP_P95_MS (default 3000) and a step marked `download` (today
// the PRN and PERN CSV) under LOAD_TEST_PRN_DOWNLOAD_P95_MS (default 10000).

function positiveMilliseconds(env, name, defaultValue) {
  const raw = env[name] ?? String(defaultValue)
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got '${raw}'`)
  }
  return value
}

export function stepP95Thresholds(env = process.env) {
  return {
    page: positiveMilliseconds(env, 'LOAD_TEST_PRN_STEP_P95_MS', 3000),
    download: positiveMilliseconds(env, 'LOAD_TEST_PRN_DOWNLOAD_P95_MS', 10000)
  }
}

// The names of the steps that download a file rather than open a page.
export function downloadStepNames(journeys) {
  return new Set(journeys.flatMap((journey) => journey.steps).filter((step) => step.download).map((step) => step.name))
}

export function thresholdFor(stepName, thresholds, downloadSteps) {
  return downloadSteps.has(stepName) ? thresholds.download : thresholds.page
}
