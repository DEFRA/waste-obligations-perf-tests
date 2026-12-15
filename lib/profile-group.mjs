import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserPlan, groupTimeout } from './arrival-plan.mjs'
import { reserveExports } from '../scenarios/frontend/lib/export-comparison.js'
import { profileAccounts } from '../scenarios/frontend/lib/profile-accounts.js'
import { initialiseLoadTestSession, loadTestUserMix } from '../scenarios/frontend/lib/load-test-session.js'

const repository = fileURLToPath(new URL('../', import.meta.url))
const csoc = 'browser-load'
const prn = 'prn-obligations-browser-load'
const aliases = {
  all: ['k6', 'lighthouse', csoc],
  'prn-obligations': ['prn-obligations-lighthouse', prn]
}
const allowed = new Set(Object.values(aliases).flat())
const paced = name => name === csoc || name === prn

export function groupMembers(value) {
  const members = (value || '').split(',').flatMap(raw => {
    const name = raw.trim()
    return Object.hasOwn(aliases, name) ? aliases[name] : [name]
  })
  for (const name of members) {
    if (!allowed.has(name)) throw new Error('Unsupported LOAD_TEST_PROFILES member: ' + name)
  }
  if (new Set(members).size !== members.length) throw new Error('Overlapping LOAD_TEST_PROFILES members')
  if (members.length < 2) throw new Error('Choose at least two group members')
  if (process.env.ENVIRONMENT === 'local' && members.includes(prn) && members.includes('prn-obligations-lighthouse')) {
    throw new Error('LOCAL PRN audits and load share mutable notes. Run them sequentially with PROFILE=prn-obligations')
  }
  groupTimeout(process.env)
  if (members.includes(csoc)) browserPlan('csoc')
  if (members.includes(prn)) browserPlan('prn')
  return members
}

// A Lighthouse audit selected via all follows the browser account mix.
// An explicit lighthouse member continues to exercise both account types.
export function memberEnvironment(name, env) {
  const fromAll = (env.LOAD_TEST_PROFILES || '').split(',').some(item => item.trim() === 'all')
  return {
    ...env, PROFILE: name,
    LOAD_TEST_AUDIT_FROM_ALL: String(name === 'lighthouse' && fromAll)
  }
}

export function validateGroup(members, env = process.env) {
  const required = ['ENVIRONMENT', 'CI', 'WASTE_OBLIGATION_USERNAME', 'WASTE_OBLIGATION_PASSWORD',
    'WASTE_OBLIGATION_SUBMITTER_ID', 'WASTE_OBLIGATION_SUBMITTER_EMAIL']
  if (members.includes('k6')) required.push('TEST_SCENARIO')
  for (const name of required) {
    if (!env[name]) throw new Error(name + ' is required for group')
  }
  for (const name of members) {
    if (name !== 'k6') profileAccounts(name, memberEnvironment(name, env))
  }
}

// The stub accepts one allocation mix per lease. Keep its original userIndex
// values because the frontend forwards those indices on every request.
export async function allocateGroup(dir, mixes, { initialise = initialiseLoadTestSession, signal } = {}) {
  // The PRN child removes its four trailing comparison slots before dispatch.
  const exportAccountType = mixes[prn].complianceSchemeUserCount ? 'cso' : 'dp'
  const pools = { ...mixes, [prn]: reserveExports(mixes[prn], exportAccountType) }
  const sum = key => pools[csoc][key] + pools[prn][key]
  const session = await initialise({ signal, exportAccountType, mix: {
    userCount: sum('userCount'),
    directProducerUserCount: sum('directProducerUserCount'),
    complianceSchemeUserCount: sum('complianceSchemeUserCount')
  } })
  for (const [name, mix] of Object.entries(pools)) {
    const take = (list, count) => name === csoc ? list.slice(0, count) : list.slice(list.length - count)
    writeFileSync(join(dir, name + '.json'), JSON.stringify({
      ...mix, runId: session.runId, prnLatency: session.prnLatency,
      directProducerAllocations: take(session.directProducerAllocations, mix.directProducerUserCount),
      complianceSchemeAllocations: take(session.complianceSchemeAllocations, mix.complianceSchemeUserCount)
    }), { mode: 0o600 })
  }
}

export async function runGroup(members, root = repository, cleanupMs = 30000) {
  const dir = mkdtempSync(join(tmpdir(), 'perf-group-'))
  const results = join(root, 'results', 'group')
  mkdirSync(results, { recursive: true })
  const browsers = members.filter(paced)
  const deadline = performance.now() + groupTimeout(process.env)
  const jobs = []
  let preparationFailed = false
  let firstFailure
  const launch = name => {
    const backend = name === 'k6'
    const cwd = join(root, 'scenarios', backend ? 'backend' : 'frontend')
    const output = join(results, name)
    mkdirSync(output, { recursive: true })
    const env = { ...memberEnvironment(name, process.env), LOAD_TEST_MEMBER_RESULTS: output }
    if (paced(name)) {
      env.LOAD_TEST_GROUP_BARRIER = dir
    }
    console.log('Starting group member ' + name)
    const child = spawn('./entrypoint.sh', [], { cwd, env, stdio: 'inherit' })
    const job = { name, output, child }
    job.done = new Promise(resolve => {
      child.on('error', error => console.error(name, error))
      child.once('close', code => {
        job.code = code ?? 1
        if (paced(name) && existsSync(dir) && !existsSync(join(dir, 'start'))) {
          firstFailure ??= job
          writeFileSync(join(dir, 'abort'), '')
        }
        resolve()
      })
    })
    jobs.push(job)
  }
  try {
    try {
      if (browsers.length === 2 && process.env.ENVIRONMENT !== 'local') {
        await allocateGroup(dir, {
          [csoc]: loadTestUserMix(),
          [prn]: loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' })
        }, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))) })
      }
      browsers.forEach(launch)
      while (!browsers.every(name => existsSync(join(dir, name + '.ready')))) {
        if (existsSync(join(dir, 'abort')) || performance.now() >= deadline) break
        await sleep(50)
      }
      if (existsSync(join(dir, 'abort')) || performance.now() >= deadline) {
        throw new Error('Browser preparation failed or timed out')
      }
    } catch (error) {
      preparationFailed = true
      console.error(error.message)
      for (const job of jobs) {
        job.skipped = firstFailure ? job !== firstFailure : existsSync(join(dir, job.name + '.ready'))
      }
      // Keep the marker and lease until peers unwind their finally blocks.
      // The owner retries LOCAL restoration after reaping a stalled child.
      writeFileSync(join(dir, 'abort'), '')
      const grace = performance.now() + cleanupMs
      while (jobs.some(job => job.code === undefined) && performance.now() < grace) await sleep(50)
      // The owned supervisor reaps any remaining blocked processes.
      for (const job of jobs) {
        if (job.code === undefined) job.child.kill('SIGTERM')
        job.child.unref()
      }
    }
    if (!preparationFailed) {
      writeFileSync(join(dir, 'pending'), String(Date.now() + 1000))
      renameSync(join(dir, 'pending'), join(dir, 'start'))
      members.filter(name => !paced(name)).forEach(launch)
      await Promise.all(jobs.map(job => job.done))
    }
    let failed = false
    const items = members.map(name => {
      const job = jobs.find(job => job.name === name)
      const present = !preparationFailed && job && existsSync(join(job.output, 'index.html'))
      const status = !job || job.skipped ? 'Skipped' : !preparationFailed && present && job.code === 0 ? 'Pass' : 'Fail'
      if (status !== 'Pass') failed = true
      return '<li>' + (present ? '<a href="' + name + '/index.html">' + name + '</a>' : name) + ' — ' + status + '</li>'
    })
    const message = preparationFailed ? '<p>Browser preparation failed. No group load was released.</p>' : ''
    writeFileSync(join(results, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Group results</title><h1>Group results</h1><p>Capacity covers the shared runner during each measurement window. Concurrent members contribute to the same CPU and memory readings.</p>' + message + '<ul>' + items.join('') + '</ul>')
    return failed ? 1 : 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const members = groupMembers(process.env.LOAD_TEST_PROFILES)
  validateGroup(members)
  if (process.argv[2] !== 'validate') process.exitCode = await runGroup(members)
}
