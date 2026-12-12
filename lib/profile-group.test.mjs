import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allocateGroup, groupMembers } from './profile-group.mjs'

const csoc = 'browser-load'
const prn = 'prn-obligations-browser-load'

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
  let calls = 0
  await allocateGroup(dir, { [csoc]: pool(1, 3), [prn]: pool(2, 0) }, async ({ mix }) => {
    calls++
    assert.deepEqual(mix, pool(3, 3))
    return { runId: 'same', directProducerAllocations: [0, 1, 2], complianceSchemeAllocations: [0, 1, 2] }
  })
  const get = name => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))
  assert.equal(calls, 1)
  assert.deepEqual(get(csoc).directProducerAllocations, [0])
  assert.deepEqual(get(prn).directProducerAllocations, [1, 2])
  assert.deepEqual(get(prn).complianceSchemeAllocations, [])
  assert.equal(get(csoc).runId, get(prn).runId)
})
