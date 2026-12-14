import { writeFile } from 'node:fs/promises'
import { capacityLabel, runnerCapacity, runnerSnapshot } from '../scenarios/frontend/lib/runner-capacity.js'

const [, , output, initial] = process.argv
const snapshot = await runnerSnapshot()
if (!output) {
  console.log(JSON.stringify(snapshot))
} else {
  const start = JSON.parse(initial)
  // JSON serialises missing (NaN) counters as null. Never count CPU
  // periods from container startup when the initial sample was missing.
  const capacity = runnerCapacity({
    ...start, periods: start.periods ?? NaN, throttled: start.throttled ?? NaN
  }, snapshot)
  const report = { profile: process.env.PROFILE, ...capacity }
  await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  console.log(capacityLabel(capacity))
}
