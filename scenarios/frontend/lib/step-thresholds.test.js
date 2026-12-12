import assert from 'node:assert/strict'
import test from 'node:test'

import { journeys } from './prn-obligations-steps.js'
import { downloadStepNames, stepP95Thresholds, thresholdFor } from './step-thresholds.js'

test('pages default to 3000 ms and downloads to 10000 ms', () => {
  assert.deepEqual(stepP95Thresholds({}), { page: 3000, download: 10000 })
})

test('each limit can be set on its own', () => {
  assert.deepEqual(
    stepP95Thresholds({ LOAD_TEST_PRN_STEP_P95_MS: '2500', LOAD_TEST_PRN_DOWNLOAD_P95_MS: '8000' }),
    { page: 2500, download: 8000 }
  )
})

test('a limit that is not a positive number stops the run', () => {
  assert.throws(() => stepP95Thresholds({ LOAD_TEST_PRN_DOWNLOAD_P95_MS: '0' }), /LOAD_TEST_PRN_DOWNLOAD_P95_MS must be a positive number/)
  assert.throws(() => stepP95Thresholds({ LOAD_TEST_PRN_STEP_P95_MS: 'fast' }), /LOAD_TEST_PRN_STEP_P95_MS must be a positive number/)
})

test('the CSV download gets the download limit and a page step the page limit', () => {
  const downloads = downloadStepNames(journeys)
  const thresholds = { page: 3000, download: 10000 }

  assert.equal(thresholdFor('obligations-csv-download', thresholds, downloads), 10000)
  assert.equal(thresholdFor('prns-csv-download', thresholds, downloads), 10000)
  assert.equal(thresholdFor('prns-list', thresholds, downloads), 3000)
})
