import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const loadTestSessionPath =
  '/admin/load-test-sessions'

function requiredEnvironmentValue(name) {
  const value = process.env[name]

  if (!value) {
    throw new Error(`${name} must be set for the frontend load test`)
  }

  return value
}

function loadTestStubBaseUrl() {
  return requiredEnvironmentValue('EPR_AZURE_STUB_BASE_URL').replace(/\/$/, '')
}

// `countVariable` lets a load test read its own user count (the PRN test reads
// LOAD_TEST_PRN_USER_COUNT) without changing the CSoC test's.
export function loadTestUserMix({ countVariable = 'LOAD_TEST_USER_COUNT', env = process.env } = {}) {
  const raw = env[countVariable] ?? '40'
  const userCount = Number(raw)

  if (!Number.isInteger(userCount) || userCount < 1) {
    throw new Error(
      `${countVariable} must be a positive integer, got '${raw}'`
    )
  }

  const percentageRaw = env.LOAD_TEST_CSO_PERCENTAGE ?? '75'
  const complianceSchemePercentage = Number(percentageRaw)

  if (
    !Number.isFinite(complianceSchemePercentage) ||
    complianceSchemePercentage < 0 ||
    complianceSchemePercentage > 100
  ) {
    throw new Error(
      `LOAD_TEST_CSO_PERCENTAGE must be between 0 and 100, got '${percentageRaw}'`
    )
  }

  const complianceSchemeUserCount = Math.round(
    userCount * (complianceSchemePercentage / 100)
  )

  return {
    userCount,
    directProducerUserCount: userCount - complianceSchemeUserCount,
    complianceSchemeUserCount
  }
}

function loadTestRunId() {
  const value = process.env.EPR_LOAD_TEST_RUN_ID

  if (!value) {
    return randomUUID()
  }

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('EPR_LOAD_TEST_RUN_ID must be a UUID')
  }

  return value
}

function findAllocations(response, userId, expectedCount) {
  const user = response?.users?.find((candidate) => candidate.userId === userId)

  if (!Array.isArray(user?.allocations)) {
    throw new Error(
      `The load-test stub did not return allocations for user ID ${userId}`
    )
  }

  if (user.allocations.length !== expectedCount) {
    throw new Error(
      `The load-test stub returned ${user.allocations.length} allocations for user ID ${userId}, expected ${expectedCount}`
    )
  }

  return user.allocations
}

// `mix` lets a load test allocate its own user mix (the PRN test's
// LOAD_TEST_PRN_USER_COUNT) instead of the CSoC test's.
export async function initialiseLoadTestSession({ mix = loadTestUserMix(), signal, exportAccountType } = {}) {
  // Only the PRN browser workload reserves export allocations. A group
  // requests these once in its parent, before the two members start.
  const prnLatency = exportAccountType ? process.env.LOAD_TEST_PRN_LATENCY || undefined : undefined
  if (prnLatency && !['lower', 'higher'].includes(prnLatency)) {
    throw new Error('LOAD_TEST_PRN_LATENCY must be lower, higher or unset')
  }
  const runId = loadTestRunId()
  const {
    complianceSchemeUserCount,
    directProducerUserCount,
    userCount
  } = mix
  const dir = process.env.LOAD_TEST_GROUP_BARRIER
  if (dir) {
    const file = join(dir, process.env.PROFILE + '.json')
    if (existsSync(file)) {
      const session = JSON.parse(readFileSync(file, 'utf8'))
      if (session.runId !== runId || session.directProducerAllocations.length !== directProducerUserCount ||
          session.complianceSchemeAllocations.length !== complianceSchemeUserCount) {
        throw new Error('Group allocations do not match the requested browser pool')
      }
      if (exportAccountType && session.prnLatency !== prnLatency) {
        throw new Error('Group PRN latency does not match the requested setting')
      }
      return session
    }
  }
  const response = await fetch(`${loadTestStubBaseUrl()}${loadTestSessionPath}`, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      runId,
      exportAccountType,
      prnLatency,
      directProducerUserCount,
      complianceSchemeUserCount
    })
  })

  if (!response.ok) {
    throw new Error(
      `Load-test session initialisation failed: ${response.status} ${await response.text()}`
    )
  }

  const body = await response.json()
  if ((body.prnLatency ?? undefined) !== prnLatency) {
    throw new Error('Azure stub did not confirm the requested PRN latency. Check the deployed stub version.')
  }

  if (
    body.runId !== runId ||
    body.userCount !== userCount ||
    body.directProducerUserCount !== directProducerUserCount ||
    body.complianceSchemeUserCount !== complianceSchemeUserCount
  ) {
    throw new Error('Load-test stub returned an unexpected session response')
  }

  const directProducerAllocations = findAllocations(
    body,
    '79d0deab-c22d-4c30-8082-508ff8dc1bd7',
    directProducerUserCount
  )
  const complianceSchemeAllocations = findAllocations(
    body,
    '579c319d-d552-47a2-bf4c-5a125a3183bc',
    complianceSchemeUserCount
  )

  return {
    runId,
    prnLatency,
    userCount,
    directProducerUserCount,
    complianceSchemeUserCount,
    directProducerAllocations,
    complianceSchemeAllocations
  }
}

export function loadTestSessionHeaders(runId, userIndex) {
  return { 'X-EPR-Load-Test-Session': loadTestSessionKey(runId, userIndex) }
}

export function loadTestSessionKey(runId, userIndex) {
  return `${runId}:${userIndex}`
}
