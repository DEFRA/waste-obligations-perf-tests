import { writeFile } from 'node:fs/promises'
import { capacityLabel, reportedCapacity, runnerSnapshot } from '../scenarios/frontend/lib/runner-capacity.js'

const [, , output, initial] = process.argv
const snapshot = await runnerSnapshot()
if (!output) {
  console.log(JSON.stringify(snapshot))
} else {
  const start = JSON.parse(initial)
  const capacity = await reportedCapacity(start, snapshot)
  const report = { profile: process.env.PROFILE, ...capacity }
  await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  console.log(capacityLabel(capacity))
}
