import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserPlan, groupTimeout } from './arrival-plan.mjs'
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

// The stub accepts one allocation mix per lease. Keep its original userIndex
// values because the frontend forwards those indices on every request.
export async function allocateGroup(dir, mixes, { initialise = initialiseLoadTestSession, signal } = {}) {
  const sum = key => mixes[csoc][key] + mixes[prn][key]
  const session = await initialise({ signal, mix: {
    userCount: sum('userCount'),
    directProducerUserCount: sum('directProducerUserCount'),
    complianceSchemeUserCount: sum('complianceSchemeUserCount')
  } })
  for (const [name, mix] of Object.entries(mixes)) {
    const take = (list, count) => name === csoc ? list.slice(0, count) : list.slice(list.length - count)
    writeFileSync(join(dir, name + '.json'), JSON.stringify({
      ...mix, runId: session.runId,
      directProducerAllocations: take(session.directProducerAllocations, mix.directProducerUserCount),
      complianceSchemeAllocations: take(session.complianceSchemeAllocations, mix.complianceSchemeUserCount)
    }), { mode: 0o600 })
  }
}

export async function runGroup(members, root = repository) {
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
    const env = { ...process.env, PROFILE: name, LOAD_TEST_MEMBER_RESULTS: output }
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
      // A seeded LOCAL PRN child must finish its database restoration.
      writeFileSync(join(dir, 'abort'), '')
      const restore = jobs.find(job => job.name === prn && process.env.ENVIRONMENT === 'local')
      if (restore) await restore.done
      const grace = performance.now() + 30000
      while (jobs.some(job => job.code === undefined) && performance.now() < grace) await sleep(50)
      // The owned supervisor reaps any remaining blocked processes.
      for (const job of jobs) job.child.unref()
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
    writeFileSync(join(results, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Group results</title><h1>Group results</h1>' + message + '<ul>' + items.join('') + '</ul>')
    return failed ? 1 : 0
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const members = groupMembers(process.env.LOAD_TEST_PROFILES)
  if (process.argv[2] !== 'validate') process.exitCode = await runGroup(members)
}
