import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('unified report records the profile and limits without exposing settings or inventing throttling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('./runner-report.mjs', import.meta.url))
  const sample = JSON.parse(execFileSync(process.execPath, [script]))
  assert.ok('cpuLimit' in sample)
  const start = { cpuLimit: 4, memoryBytes: 8 * 2 ** 30, periods: null, throttled: null }
  const report = join(dir, 'runner-capacity.json')
  const label = execFileSync(process.execPath, [script, report, JSON.stringify(start)], {
    env: { PROFILE: 'k6', EPR_USER_PASSWORD: 'test-only' }, encoding: 'utf8'
  })
  assert.match(label, /4 vCPU .*8.0 GiB .*throttled unknown/)
  assert.deepEqual(JSON.parse(await readFile(report)), { profile: 'k6', ...start })
})
