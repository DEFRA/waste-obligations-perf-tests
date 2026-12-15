import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prnSession, writeReport } from '../tests/prn-obligations-load-test.js'

test('LOCAL needs no stub and refuses simulated latency', async () => {
  const env = { ENVIRONMENT: 'local' }
  assert.equal(await prnSession({}, 'dp', env), null)
  for (const mode of ['lower', 'higher']) {
    await assert.rejects(prnSession({}, 'dp', { ...env, LOAD_TEST_PRN_LATENCY: mode }), /requires Azure stub/)
  }
})

test('both PRN reports identify the confirmed latency mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prn-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const meta = { exports: [], failures: [], capacity: {}, p95Thresholds: {}, thinkTimeMs: {} }
  for (const session of [null, {}, { prnLatency: 'lower' }, { prnLatency: 'higher' }]) {
    await writeReport([], meta, [], session, dir)
    const expected = session?.prnLatency ?? 'off'
    const report = JSON.parse(await readFile(join(dir, 'load-test-results.json'), 'utf8'))
    assert.equal(report.meta.prnLatency, expected)
    assert.ok((await readFile(join(dir, 'index.html'), 'utf8')).includes('Azure stub PRN latency: ' + expected))
  }
})
