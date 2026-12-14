import assert from 'node:assert/strict'
import test from 'node:test'
import { allocateWithExports, compareExports, checkExportRows } from './export-comparison.js'

const counts = [6000, 100, 500, 3300]
const fixtures = counts.map((exportNoteCount, i) => ({ exportNoteCount, organisationId: 'org' + i, userIndex: i + 3 }))
const mix = { userCount: 4, complianceSchemeUserCount: 3, directProducerUserCount: 1 }

test('reserved schemes never enter the scheduled mix and an old stub cannot silently pass', async () => {
  const initialise = async ({ mix, exportAccountType }) => {
    assert.equal(mix.userCount, 8)
    assert.equal(mix.complianceSchemeUserCount, 7)
    assert.equal(exportAccountType, 'cso')
    return { directProducerAllocations: [1], complianceSchemeAllocations: [1, 2, 3, ...fixtures] }
  }
  const session = await allocateWithExports(mix, 'cso', { initialise })
  assert.deepEqual(session.exportAllocations, fixtures)
  assert.deepEqual(session.complianceSchemeAllocations, [1, 2, 3])
  assert.equal(session.userCount, 4)
  await assert.rejects(allocateWithExports(mix, 'cso', {
    initialise: async () => ({ complianceSchemeAllocations: Array(7).fill({}) })
  }), /Missing PRN export/)
})

const csv = count => 'PRN or PERN number,PRN or PERN,Status,Issued by\r\n' +
  Array.from({ length: count }, (_, i) => `ER26${100000 + i},PRN,Accepted,Test\r\n`).join('')

test('truncated, duplicate and wrong-year CSVs fail even with a valid header', () => {
  assert.equal(checkExportRows(csv(4800), 2026, 6000), 4800)
  for (const bad of [csv(79), csv(80).replace('ER26100001', 'ER26100000'), csv(80).replace('ER26', 'ER25')]) {
    assert.throws(() => checkExportRows(bad, 2026, 100), /Unexpected export/)
  }
})

test('each size gets a separate authenticated download even after a failure', async () => {
  process.env.EPR_BASE_URL = 'https://test.invalid'
  const seen = []
  const browser = {
    async newContext({ extraHTTPHeaders }) {
      const i = seen.length
      seen.push(extraHTTPHeaders['X-EPR-Load-Test-Session'])
      return {
        async close() {},
        async newPage() {
          return { request: { get: async url => {
            assert.match(url, new RegExp('/cso/org' + i + '/obligations/prns.csv'))
            return {
              status: () => 200,
              headers: () => ({ 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="PRNDetail_2026.csv"' }),
              body: async () => Buffer.from(csv(i === 1 ? 1 : counts[i] * 0.8)), dispose: async () => {}
            }
          } } }
        }
      }
    }
  }
  const rows = await compareExports({ browser, signIn: async () => ({}), account: { type: 'cso', journey: 'cso' },
    runId: 'run', allocations: fixtures, year: 2026, url: process.env.EPR_BASE_URL, limit: 10000 })
  assert.deepEqual(rows.map(r => r.status), ['PASS', 'FAIL', 'PASS', 'PASS'])
  assert.deepEqual(rows.map(r => r.rows), [4800, undefined, 400, 2640])
  assert.deepEqual(seen, [3, 4, 5, 6].map(i => 'run:' + i))
})
