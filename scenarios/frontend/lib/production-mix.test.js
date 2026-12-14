import test from 'node:test'
import assert from 'node:assert/strict'
import { browserPlan, plannedStarts } from '../../../lib/arrival-plan.mjs'
import { productionTurn } from './prn-obligations-steps.js'
import { runJourney } from './prn-journey-runner.js'

test('the standalone mix keeps its own 15-minute schedule and leaves the full comparison alone', () => {
  const env = { PROFILE: 'prn-obligations-production-mix', LOAD_TEST_PRN_STAGES: '4@600' }
  const plan = browserPlan('prn', env)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].durationMs, 900000)
  assert.equal(plannedStarts(plan[0]), 15)
  assert.equal(plannedStarts(browserPlan('prn', { ...env, PROFILE: 'prn-obligations-browser-load' })[0]), 40)
  const turns = Array.from({ length: 15 }, (_, i) => productionTurn(i)).flat()
  assert.equal(turns.filter(j => j.name === 'manage-obligations').length, 9)
  assert.equal(turns.filter(j => j.name === 'browse-prns').length, 6)
  assert.ok(turns.every(j => !j.mutates))
  const steps = turns.flatMap(j => j.steps)
  assert.equal(steps.filter(s => s.download).length, 1)
  assert.equal(steps.filter(s => s.name === 'prns-next-page-6').length, 2)
  assert.equal(steps.filter(s => s.name.startsWith('prns-list-filter-')).length, 7)
  assert.equal(steps.filter(s => s.name === 'prn-submit-year').length, 1)
})

test('pagination checks the page, year, filter, sort and page size after navigation', () => {
  const step = productionTurn(6)[0].steps.find(s => s.name === 'prns-next-page-2')
  const url = new URL('https://example.test/prns?year=2026&page=2&material=Aluminium&sort=IssuedAtAscending&pageSize=20')
  const verify = () => step.verify({ url: () => url.href }, { year: 2026 })
  verify()
  for (const [key, value] of [...url.searchParams]) {
    url.searchParams.delete(key)
    assert.throws(verify, new RegExp(key))
    url.searchParams.set(key, value)
  }
})

test('missing December notes skip both steps without interacting with a stale page', async () => {
  const choice = productionTurn(11)[1]
  const rows = await runJourney({}, choice, { pool: { decemberWasteNote: () => null } })
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.passed && row.skipped))
  const submit = choice.steps[1]
  const verify = year => submit.verify({ url: () => 'https://example.test/prns/id/confirm-accept?year=2026&acceptYear=' + year }, { year: 2026 })
  verify(2026)
  assert.throws(() => verify(2027), /acceptance year/)
})
