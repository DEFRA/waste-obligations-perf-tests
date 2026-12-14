import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  const json = await readFile(report, 'utf8')
  assert.doesNotMatch(json, /EPR_USER_PASSWORD|test-only/)
  const stats = JSON.parse(json)
  assert.equal(stats.profile, 'k6')
  for (const [field, value] of Object.entries(start)) assert.equal(stats[field], value)
  for (const field of ['usageUsec', 'averageVcpu', 'throttledUsec', 'oomKills']) assert.equal(stats[field], null)
})

test('the unified report links to uploaded stats and fails a rejected upload', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runner-upload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const frontend = join(root, 'scenarios/frontend')
  await mkdir(join(frontend, 'lib'), { recursive: true })
  await mkdir(join(root, 'lib'))
  for (const file of ['entrypoint.sh', 'lib/runner-report.mjs', 'scenarios/frontend/lib/runner-capacity.js', 'scenarios/frontend/lib/runner-cgroups.js']) {
    await copyFile(new URL('../' + file, import.meta.url), join(root, file))
  }
  await writeFile(join(root, 'lib/load-test-run-lease.sh'), `
acquire_load_test_run_lease() { return 0; }
ensure_load_test_run_lease() { return 0; }
release_load_test_run_lease() { return 0; }
`)
  await writeFile(join(frontend, 'entrypoint.sh'), `#!/bin/sh
mkdir -p results
if [ "$PROFILE" = prn-obligations-browser-load ] || [ "$PROFILE" = prn-obligations-production-mix ]; then
  mkdir -p results/prn-obligations-load
  echo '{}' > results/prn-obligations-load/load-test-results.json
fi
touch results/index.html
`, { mode: 0o755 })
  await writeFile(join(root, 'aws'), `#!/bin/sh
[ "$1 $2" = "s3 cp" ] && [ "$5" = "--recursive" ] || exit 2
[ "$UPLOAD_FAIL" = "true" ] && exit 1
mkdir -p "$4" && cp -R "$3/." "$4/"
`, { mode: 0o755 })
  const dest = join(root, 'published')
  function run(profile, fail) {
    return spawnSync('sh', ['entrypoint.sh'], {
      cwd: root, encoding: 'utf8', env: {
        PATH: root + ':' + process.env.PATH, PROFILE: profile, CI: 'true',
        RESULTS_OUTPUT_S3_PATH: dest, UPLOAD_FAIL: String(fail)
      }
    })
  }
  const success = run('prn-obligations-browser-load', false)
  assert.equal(success.status, 0, success.stderr)
  const index = await readFile(join(dest, 'index.html'), 'utf8')
  const links = [...index.matchAll(/href="([^"]+)" download/g)].map(match => match[1])
  assert.deepEqual(links, ['runner-capacity.json', 'frontend/prn-obligations-load/load-test-results.json'])
  for (const link of links) JSON.parse(await readFile(join(dest, link)))
  const sample = run('prn-obligations-production-mix', false)
  assert.equal(sample.status, 0, sample.stderr)
  assert.match(await readFile(join(dest, 'index.html'), 'utf8'), /PROFILE=prn-obligations-production-mix/)
  assert.equal(JSON.parse(await readFile(join(dest, 'runner-capacity.json'))).profile, 'prn-obligations-production-mix')
  const audit = run('prn-obligations-lighthouse', false)
  assert.equal(audit.status, 0, audit.stderr)
  assert.doesNotMatch(await readFile(join(root, 'results/index.html'), 'utf8'), /load-test-results.json/)
  await assert.rejects(readFile(join(root, 'results', links[1])), { code: 'ENOENT' })
  const rejected = run('k6', true)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /Results upload failed/)
  assert.doesNotMatch(rejected.stdout, /Results published/)
  assert.doesNotMatch(await readFile(join(root, 'results/index.html'), 'utf8'), /load-test-results.json/)
})
