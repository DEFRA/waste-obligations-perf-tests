import { randomUUID } from 'node:crypto'

const loadTestSessionPath =
  '/admin/load-test-sessions'
const maxStartJitterMilliseconds = 2_147_483_647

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

export function loadTestUserIterations({ variable = 'LOAD_TEST_USER_ITERATIONS' } = {}) {
  const raw = process.env[variable] ?? '1'
  const iterationCount = Number(raw)

  if (!Number.isInteger(iterationCount) || iterationCount < 1) {
    throw new Error(
      `${variable} must be a positive integer, got '${raw}'`
    )
  }

  return iterationCount
}

export function loadTestUserStartJitterMilliseconds() {
  const raw = process.env.LOAD_TEST_USER_START_JITTER_MS ?? '0'
  const jitterMilliseconds = Number(raw)

  if (
    !Number.isInteger(jitterMilliseconds) ||
    jitterMilliseconds < 0 ||
    jitterMilliseconds > maxStartJitterMilliseconds
  ) {
    throw new Error(
      `LOAD_TEST_USER_START_JITTER_MS must be an integer between 0 and ${maxStartJitterMilliseconds}, got '${raw}'`
    )
  }

  return jitterMilliseconds
}

export function loadTestRatePerMinute() {
  const raw = process.env.LOAD_TEST_RATE_PER_MINUTE
  if (!raw) return null
  const rate = Number(raw)
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(
      `LOAD_TEST_RATE_PER_MINUTE must be a positive number, got '${raw}'`
    )
  }
  return rate
}

export function loadTestDurationMilliseconds() {
  const raw = process.env.LOAD_TEST_DURATION_MS
  if (!raw) return null
  const ms = Number(raw)
  if (!Number.isInteger(ms) || ms < 1) {
    throw new Error(
      `LOAD_TEST_DURATION_MS must be a positive integer, got '${raw}'`
    )
  }
  return ms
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
export async function initialiseLoadTestSession({ mix = loadTestUserMix() } = {}) {
  const runId = loadTestRunId()
  const {
    complianceSchemeUserCount,
    directProducerUserCount,
    userCount
  } = mix
  const response = await fetch(`${loadTestStubBaseUrl()}${loadTestSessionPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      runId,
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
