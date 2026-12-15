import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initialiseLoadTestSession } from '../scenarios/frontend/lib/load-test-session.js'
import { allocateWithExports } from '../scenarios/frontend/lib/export-comparison.js'
import { profileAccounts } from '../scenarios/frontend/lib/profile-accounts.js'
import { allocateGroup, groupMembers, runGroup, memberEnvironment, validateGroup } from './profile-group.mjs'

const csoc = 'browser-load'
const prn = 'prn-obligations-browser-load'

test('root refuses to collect legacy snapshots from frontend results', t => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-prn-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reports = join(root, 'scenarios/frontend/results/nested')
  mkdirSync(reports, { recursive: true })
  const file = join(reports, 'local-prn-snapshot.json')
  writeFileSync(file, 'previous')
  writeFileSync(join(root, 'entrypoint.sh'), readFileSync(new URL('../entrypoint.sh', import.meta.url)))
  const result = spawnSync('sh', ['entrypoint.sh'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /before collecting frontend results/)
  assert.equal(readFileSync(file, 'utf8'), 'previous')
})

test('standalone children keep caller selections when loading their own env.sh', t => {
  const root = mkdtempSync(join(tmpdir(), 'child-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [child, key, choice] of [
    ['frontend', 'PROFILE', prn], ['frontend', 'LOAD_TEST_PRN_STAGES', '1@60'], ['backend', 'TEST_SCENARIO', 'get-obligations/baseline.js']
  ]) {
    writeFileSync(join(root, 'env.sh'), `export ${key}=all\ntrap 'echo "$${key}"' EXIT\n`)
    const script = new URL(`../scenarios/${child}/entrypoint.sh`, import.meta.url)
    writeFileSync(join(root, 'entrypoint.sh'), readFileSync(script))
    const result = spawnSync('sh', ['entrypoint.sh'], {
      cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, [key]: choice }
    })
    assert.match(result.stdout + result.stderr, /ENVIRONMENT (?:is )?not set/)
    assert.equal(result.stdout.trim().split('\n').at(-1), choice)
  }
})

test('root entrypoint preserves the selected group and k6 script over env.sh defaults', t => {
  const root = mkdtempSync(join(tmpdir(), 'group-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'lib'))
  writeFileSync(join(root, 'entrypoint.sh'), readFileSync(new URL('../entrypoint.sh', import.meta.url)))
  writeFileSync(join(root, 'env.sh'), 'export PROFILE=all\nexport TEST_SCENARIO=all\nexport LOAD_TEST_PROFILES=k6,lighthouse\nexport LOAD_TEST_STAGES=40@60\n')
  writeFileSync(join(root, 'lib/profile-group.mjs'), `
    console.log(process.argv[2], process.env.PROFILE, process.env.TEST_SCENARIO, process.env.LOAD_TEST_PROFILES, process.env.LOAD_TEST_STAGES)
    process.exit(1) // Stop after validation, before the lease.
  `)
  const result = spawnSync('sh', ['entrypoint.sh'], {
    cwd: root, encoding: 'utf8',
    env: { PATH: process.env.PATH, PROFILE: 'group', TEST_SCENARIO: 'get-obligations/baseline.js',
      LOAD_TEST_PROFILES: 'browser-load,k6', LOAD_TEST_STAGES: '1@60' }
  })
  assert.equal(result.status, 2)
  assert.match(result.stdout, /validate group get-obligations\/baseline\.js browser-load,k6 1@60/)
})

test('groups expand aliases once and reject overlap before starting work', () => {
  assert.deepEqual(groupMembers('all, ' + prn), ['k6', 'lighthouse', csoc, prn])
  for (const value of [undefined, 'k6', 'group,k6', 'settings,k6', 'all,k6',
    'k6,k6', 'unsubmitted-journey,k6', 'prn-obligations,' + prn, 'k6,', 'constructor,k6']) {
    assert.throws(() => groupMembers(value))
  }
})

test('one lease and allocation session give members separate organisation indices', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-group-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pool = (dp, cso) => ({
    userCount: dp + cso, directProducerUserCount: dp, complianceSchemeUserCount: cso
  })
  const runId = 'a23c8152-2079-4f35-982a-51a137a937d6'
  let calls = 0
  await allocateGroup(dir, { [csoc]: pool(1, 3), [prn]: pool(2, 0) }, { initialise: async ({ mix, exportAccountType }) => {
    calls++
    assert.equal(exportAccountType, 'dp')
    assert.deepEqual(mix, pool(7, 3))
    const samples = [6000, 100, 500, 3300].map(exportNoteCount => ({ exportNoteCount }))
    return { runId, prnLatency: 'lower', directProducerAllocations: [0, 1, 2, ...samples], complianceSchemeAllocations: [0, 1, 2] }
  } })
  const get = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))
  assert.equal(calls, 1)
  assert.deepEqual(get(csoc).directProducerAllocations, [0])
  assert.equal(get(prn).directProducerAllocations.length, 6)
  assert.deepEqual(get(prn).complianceSchemeAllocations, [])
  assert.equal(get(csoc).runId, get(prn).runId)
  const previous = process.env
  t.after(() => { process.env = previous })
  for (const [name, mix] of [[csoc, pool(1, 3)], [prn, pool(2, 0)]]) {
    process.env = { PROFILE: name, EPR_LOAD_TEST_RUN_ID: runId, LOAD_TEST_GROUP_BARRIER: dir }
    if (name === prn) {
      await assert.rejects(allocateWithExports(mix, 'dp'), /Group PRN latency/)
      process.env.LOAD_TEST_PRN_LATENCY = 'lower'
      const session = await allocateWithExports(mix, 'dp')
      assert.equal(session.prnLatency, 'lower')
      assert.deepEqual(session.directProducerAllocations, [1, 2])
      assert.deepEqual(session.exportAllocations.map(a => a.exportNoteCount), [6000, 100, 500, 3300])
    } else {
      assert.deepEqual(await initialiseLoadTestSession({ mix }), get(name))
    }
    await assert.rejects(initialiseLoadTestSession({ mix: pool(1, 1) }), /allocations do not match/)
  }
})

test('group launches browser before k6, reports child failures and ignores stale results', async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-run-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const backend = join(root, 'scenarios', 'backend')
  const frontend = join(root, 'scenarios', 'frontend')
  mkdirSync(join(backend, 'results'), { recursive: true })
  mkdirSync(frontend, { recursive: true })
  writeFileSync(join(backend, 'results', 'index.html'), 'previous run')
  writeFileSync(join(frontend, 'entrypoint.sh'), `#!/bin/sh
set -eu
touch "$LOAD_TEST_GROUP_BARRIER/$PROFILE.ready"
while [ ! -f "$LOAD_TEST_GROUP_BARRIER/start" ]; do sleep 0.05; done
echo current >"$LOAD_TEST_MEMBER_RESULTS/index.html"
`, { mode: 0o755 })
  writeFileSync(join(backend, 'entrypoint.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  assert.equal(await runGroup([csoc, 'k6'], root), 1)
  const report = readFileSync(join(root, 'results/group/index.html'), 'utf8')
  assert.match(report, /browser-load<\/a> — Pass/)
  assert.match(report, /k6 — Fail/)
  assert.doesNotMatch(report, /k6\/index.html/)
})

test('a failed browser preparation cancels peers before release and waits for cleanup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-prepare-'))
  const previous = process.env.ENVIRONMENT
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    if (previous === undefined) delete process.env.ENVIRONMENT
    else process.env.ENVIRONMENT = previous
  })
  process.env.ENVIRONMENT = 'local'
  const frontend = join(root, 'scenarios', 'frontend')
  mkdirSync(frontend, { recursive: true })
  writeFileSync(join(frontend, 'entrypoint.sh'), `#!/bin/sh
set -eu
if [ "$PROFILE" = browser-load ]; then
  while [ ! -f "$LOAD_TEST_GROUP_BARRIER/prn-obligations-browser-load.ready" ]; do sleep 0.05; done
  exit 1
fi
touch "$LOAD_TEST_GROUP_BARRIER/$PROFILE.ready"
while [ ! -f "$LOAD_TEST_GROUP_BARRIER/abort" ]; do sleep 0.05; done
test ! -e "$LOAD_TEST_GROUP_BARRIER/start"
echo restored > "$LOAD_TEST_MEMBER_RESULTS/restored"
exit 1
`, { mode: 0o755 })
  assert.equal(await runGroup([csoc, prn, 'k6'], root), 1)
  const report = readFileSync(join(root, 'results/group/index.html'), 'utf8')
  assert.match(report, /browser-load — Fail/)
  assert.match(report, /prn-obligations-browser-load — Skipped/)
  assert.match(report, /k6 — Skipped/)
  assert.equal(readFileSync(join(root, 'results/group', prn, 'restored'), 'utf8').trim(), 'restored')
})

test('a stalled shared allocation aborts within the preparation budget and writes the group report', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-deadline-'))
  const previous = process.env
  const fetch = globalThis.fetch
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    process.env = previous
    globalThis.fetch = fetch
  })
  process.env = { ...previous, ENVIRONMENT: 'perf-test', LOAD_TEST_AUTH_TIMEOUT_SECONDS: '1',
    EPR_AZURE_STUB_BASE_URL: 'http://stub.test' }
  let aborted = false
  globalThis.fetch = (_, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 3000)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      aborted = true
      reject(signal.reason)
    })
  })
  assert.equal(await runGroup([csoc, prn], root), 1)
  assert.equal(aborted, true)
  assert.match(readFileSync(join(root, 'results/group/index.html'), 'utf8'), /Browser preparation failed/)
})

test('a stalled LOCAL member cannot hold the preparation barrier indefinitely', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-stalled-'))
  const previous = process.env
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    process.env = previous
  })
  process.env = { ...previous, ENVIRONMENT: 'local', LOAD_TEST_AUTH_TIMEOUT_SECONDS: '1' }
  const frontend = join(root, 'scenarios', 'frontend')
  mkdirSync(frontend, { recursive: true })
  writeFileSync(join(frontend, 'entrypoint.sh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 })
  assert.equal(await runGroup([prn, 'k6'], root, 50), 1)
  const report = readFileSync(join(root, 'results/group/index.html'), 'utf8')
  assert.match(report, /prn-obligations-browser-load — Fail/)
  assert.match(report, /k6 — Skipped/)
})

test('all preserves single-role Lighthouse selection and fails before release on missing credentials', () => {
  const env = {
    ENVIRONMENT: 'perf-test', CI: 'true', TEST_SCENARIO: 'all', LOAD_TEST_PROFILES: ' all ',
    WASTE_OBLIGATION_USERNAME: 'u', WASTE_OBLIGATION_PASSWORD: 'p',
    WASTE_OBLIGATION_SUBMITTER_ID: 'id', WASTE_OBLIGATION_SUBMITTER_EMAIL: 'email',
    EPR_AZURE_STUB_BASE_URL: 'http://stub', LOAD_TEST_USER_COUNT: '4'
  }
  const roles = [
    { LOAD_TEST_CSO_PERCENTAGE: '0', EPR_USER_EMAIL: 'a', EPR_USER_PASSWORD: 'b', EPR_ORG_ID: 'c' },
    { LOAD_TEST_CSO_PERCENTAGE: '100', EPR_CSO_USER_EMAIL: 'a', EPR_CSO_USER_PASSWORD: 'b', WASTE_OBLIGATION_CSO_ORG_ID: 'c' }
  ]
  for (const role of roles) {
    const selected = { ...env, ...role }
    validateGroup(groupMembers('all'), selected)
    assert.deepEqual(profileAccounts('lighthouse', memberEnvironment('lighthouse', selected)), profileAccounts('all', selected))
    assert.throws(() => validateGroup(groupMembers('k6,lighthouse'), {
      ...selected, LOAD_TEST_PROFILES: 'k6,lighthouse'
    }), /EMAIL/)
  }
  assert.throws(() => validateGroup(groupMembers('all'), env), /EPR_USER_EMAIL/)
})
