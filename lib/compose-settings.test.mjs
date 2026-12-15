import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Compose honours file settings and explicit host overrides before group validation', t => {
  if (spawnSync('docker', ['compose', 'version']).status !== 0) return t.skip('Docker Compose unavailable')
  const cwd = mkdtempSync(join(tmpdir(), 'compose-settings-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const file of ['compose.yml', 'entrypoint.sh']) copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file))
  mkdirSync(join(cwd, 'compose'))
  mkdirSync(join(cwd, 'lib'))
  writeFileSync(join(cwd, 'compose/aws.env'), '')
  const settings = { PROFILE: 'group', LOAD_TEST_PROFILES: 'k6,browser-load', LOAD_TEST_STAGES: '1@60',
    LOAD_TEST_PRN_LATENCY: 'lower', LOAD_TEST_PRN_RATE_PER_MINUTE: '2', TEST_SCENARIO: 'get-obligations/baseline.js' }
  const keys = Object.keys(settings)
  writeFileSync(join(cwd, 'compose/perf-tests.env'), keys.map(k => k + '=' + settings[k]).join('\n'))
  writeFileSync(join(cwd, 'lib/profile-group.mjs'), `
    console.log(JSON.stringify(${JSON.stringify(keys)}.map(k => process.env[k])))
    process.exit(1)
  `)
  for (const overrides of [{}, { PROFILE: 'group', LOAD_TEST_PROFILES: 'k6,lighthouse',
    LOAD_TEST_PRN_LATENCY: 'higher', LOAD_TEST_STAGES: '5@60', LOAD_TEST_PRN_RATE_PER_MINUTE: '1', TEST_SCENARIO: 'other.js' }]) {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...overrides }
    const config = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd, env, encoding: 'utf8' })
    assert.equal(config.status, 0, config.stderr)
    const service = JSON.parse(config.stdout).services['perf-tests'].environment
    const result = spawnSync('sh', ['entrypoint.sh'], { cwd, encoding: 'utf8', env: { PATH: env.PATH, ...service } })
    assert.equal(result.status, 2, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), keys.map(k => overrides[k] ?? settings[k]))
  }
})
