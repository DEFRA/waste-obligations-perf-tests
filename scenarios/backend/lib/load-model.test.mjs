import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SCENARIO_A, SCENARIO_B, SOAK, capacityThresholds, constantThresholds,
  pollingVariant, soakThresholds, spikeThresholds
} from './load-model.js'

test('k6 reports a missed arrival even when the response checks pass', () => {
  for (const thresholds of [
    constantThresholds(SCENARIO_A.rate),
    constantThresholds(SCENARIO_B.rate),
    spikeThresholds(),
    capacityThresholds,
    soakThresholds(SOAK.rate)
  ]) {
    assert.deepEqual(thresholds.dropped_iterations, ['count==0'])
  }
})

test('polling keeps the same mix when new VUs pick up later iterations', () => {
  const assignments = [[0, 4, 6], [1, 2, 5], [3, 7]]
  const variants = []
  for (const iterations of assignments) {
    for (const index of iterations) variants[index] = pollingVariant(index)
  }
  assert.deepEqual(variants, [0, 1, 2, 3, 0, 1, 2, 3])
})
