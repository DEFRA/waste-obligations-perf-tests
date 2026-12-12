import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareLocalPrns, snapshotPath } from './local-prn-data.js'

test('a pending recovery file prevents reseeding before any database command', async t => {
  assert.ok(!snapshotPath.includes('/results/'))
  const dir = await mkdtemp(join(tmpdir(), 'prn-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'snapshot.json')
  await writeFile(path, 'existing recovery data')
  await assert.rejects(prepareLocalPrns([], { snapshotPath: path }), /pending LOCAL PRN snapshot/)
  assert.equal(await readFile(path, 'utf8'), 'existing recovery data')
})
