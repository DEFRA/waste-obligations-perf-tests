import { traceFields } from '../../../lib/cdp-trace.mjs'
import { traceLog } from './response-trace.js'
import { initialiseLoadTestSession, loadTestSessionHeaders } from './load-test-session.js'
import { accountPaths, fetchPrnsCsv } from './prn-obligations-steps.js'

const sizes = [6000, 100, 500, 3300]

// Reserve separate organisations. Their notes never enter the scheduled pool.
export function reserveExports(mix, role) {
  const field = role === 'cso' ? 'complianceSchemeUserCount' : 'directProducerUserCount'
  return { ...mix, userCount: mix.userCount + sizes.length, [field]: mix[field] + sizes.length }
}

export async function allocateWithExports(mix, role, { initialise = initialiseLoadTestSession, signal } = {}) {
  const field = role === 'cso' ? 'complianceSchemeUserCount' : 'directProducerUserCount'
  const list = role === 'cso' ? 'complianceSchemeAllocations' : 'directProducerAllocations'
  const session = await initialise({
    mix: reserveExports(mix, role),
    exportAccountType: role, signal
  })
  const exports = session[list].slice(mix[field])
  if (exports.length !== sizes.length || sizes.some((size, i) => exports[i]?.exportNoteCount !== size)) {
    throw new Error('Missing PRN export allocations. Deploy the Azure stub with exportAccountType support.')
  }
  return { ...session, ...mix, [list]: session[list].slice(0, mix[field]), exportAllocations: exports }
}

// The synthetic export fixture has no multiline fields. The first column is the note number.
export function checkExportRows(text, year, total) {
  const lines = text.trimEnd().split(/\r?\n/).slice(1)
  const numbers = new Set(lines.map(line => line.split(',', 1)[0]))
  const pattern = new RegExp(`^E[RX]${String(year).slice(-2)}[0-9]{6}$`)
  if (lines.length !== total * 0.8 || numbers.size !== lines.length ||
      [...numbers].some(number => !pattern.test(number))) {
    throw new Error('Unexpected export rows, duplicate note or wrong year')
  }
  return lines.length
}

export async function compareExports({ browser, signIn, account, runId, allocations, year, url, limit }) {
  const results = []
  for (const [i, size] of sizes.entries()) {
    const row = { accountType: account.type, notes: size, year, limit, status: 'FAIL', phase: 'allocation' }
    results.push(row)
    let context
    try {
      const allocation = allocations?.[i]
      if (allocation?.exportNoteCount !== size) throw new Error('Invalid export allocation')
      row.phase = 'sign-in'
      const storageState = await signIn(browser, { account }, url)
      context = await browser.newContext({
        storageState, ignoreHTTPSErrors: true,
        extraHTTPHeaders: loadTestSessionHeaders(runId, allocation.userIndex)
      })
      const page = await context.newPage()
      const path = accountPaths(account.journey, allocation.organisationId).obligationsCsv(year)
      row.phase = 'download'
      row.startedAt = new Date().toISOString()
      const start = performance.now()
      const file = await fetchPrnsCsv(page, path, year, false, text => {
        row.elapsed = Math.round(performance.now() - start)
        row.phase = 'CSV validation'
        row.rows = checkExportRows(text, year, size)
      })
      if (file.skipped || !row.rows) throw new Error('Expected an export')
      row.bytes = file.bytes
      row.status = row.elapsed > limit ? 'SLOW' : 'PASS'
      if (row.status === 'SLOW') Object.assign(row, traceFields(file))
      delete row.phase
    } catch (error) {
      Object.assign(row, traceFields(error ?? {}))
      // Never serialize authentication errors, URLs or note identifiers.
      console.error(`Export comparison failed during ${row.phase} for ${size} notes${traceLog(row)}`)
    } finally {
      await context?.close().catch(() => {})
    }
  }
  return results
}
