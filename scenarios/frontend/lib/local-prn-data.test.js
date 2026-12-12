import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareLocalPrns, recoverGroupSnapshot, snapshotPath } from './local-prn-data.js'

test('a pending recovery file prevents reseeding before any database command', async t => {
  assert.ok(!snapshotPath.includes('/results/'))
  const dir = await mkdtemp(join(tmpdir(), 'prn-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'snapshot.json')
  await writeFile(path, 'existing recovery data')
  await assert.rejects(prepareLocalPrns([], { snapshotPath: path }), /pending LOCAL PRN snapshot/)
  assert.equal(await readFile(path, 'utf8'), 'existing recovery data')
})

test('group cleanup leaves unrelated snapshots untouched', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prn-owner-'))
  const previous = process.env
  t.after(() => {
    process.env = previous
    return rm(dir, { recursive: true, force: true })
  })
  process.env = { ENVIRONMENT: 'local', EPR_LOAD_TEST_RUN_ID: 'current', LOAD_TEST_PROFILES: 'k6,lighthouse' }
  const path = join(dir, 'snapshot.json')
  await recoverGroupSnapshot(path) // No PRN member, so no file access.
  process.env.LOAD_TEST_PROFILES = 'k6,prn-obligations-browser-load'
  const older = JSON.stringify({ runId: 'previous' })
  await writeFile(path, older)
  await recoverGroupSnapshot(path)
  assert.equal(await readFile(path, 'utf8'), older)
  process.env.LOCAL_PRN_INVOCATION_ID = 'retry'
  const stale = JSON.stringify({ runId: 'current', invocationId: 'original', container: 'different' })
  await writeFile(path, stale)
  await recoverGroupSnapshot(path)
  assert.equal(await readFile(path, 'utf8'), stale)
  await writeFile(path, JSON.stringify({ runId: 'current', invocationId: 'retry', container: 'different' }))
  await assert.rejects(recoverGroupSnapshot(path), /different database/)
  process.env.LOAD_TEST_PROFILES = 'k6,prn-obligations-lighthouse'
  await assert.rejects(recoverGroupSnapshot(path), /different database/)
})
