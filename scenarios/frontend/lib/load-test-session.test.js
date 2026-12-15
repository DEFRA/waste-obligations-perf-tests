import assert from 'node:assert/strict'
import test from 'node:test'

import {
  initialiseLoadTestSession,
  loadTestUserMix
} from './load-test-session.js'

function withEnvironment(values, action) {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))

  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    action()
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('loadTestUserMix reads the named user count and ignores the shared one', () => {
  withEnvironment(
    { LOAD_TEST_USER_COUNT: '500', LOAD_TEST_PRN_USER_COUNT: '8', LOAD_TEST_CSO_PERCENTAGE: '75' },
    () => {
      assert.deepEqual(loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' }), {
        userCount: 8,
        directProducerUserCount: 2,
        complianceSchemeUserCount: 6
      })
      assert.equal(loadTestUserMix().userCount, 500)
    }
  )
})

test('loadTestUserMix defaults the named user count to 40', () => {
  withEnvironment({ LOAD_TEST_USER_COUNT: '500', LOAD_TEST_PRN_USER_COUNT: undefined }, () => {
    assert.equal(loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' }).userCount, 40)
  })
})

test('loadTestUserMix names the variable it rejects', () => {
  withEnvironment({ LOAD_TEST_PRN_USER_COUNT: '0' }, () => {
    assert.throws(
      () => loadTestUserMix({ countVariable: 'LOAD_TEST_PRN_USER_COUNT' }),
      /LOAD_TEST_PRN_USER_COUNT must be a positive integer/
    )
  })
})

test('initialiseLoadTestSession allocates the mix it is given, not the shared user count', async () => {
  const previous = {
    EPR_AZURE_STUB_BASE_URL: process.env.EPR_AZURE_STUB_BASE_URL,
    EPR_LOAD_TEST_RUN_ID: process.env.EPR_LOAD_TEST_RUN_ID,
    LOAD_TEST_PRN_LATENCY: process.env.LOAD_TEST_PRN_LATENCY,
    LOAD_TEST_USER_COUNT: process.env.LOAD_TEST_USER_COUNT
  }
  const previousFetch = globalThis.fetch
  const runId = 'a23c8152-2079-4f35-982a-51a137a937d6'
  const allocation = (userId, userIndex) => ({ userId, userIndex, organisationId: `${userId}-${userIndex}` })
  let posted
  let confirmed

  process.env.EPR_AZURE_STUB_BASE_URL = 'http://stub.test/'
  process.env.EPR_LOAD_TEST_RUN_ID = runId
  process.env.LOAD_TEST_USER_COUNT = '500'
  globalThis.fetch = async (url, options) => {
    posted = { url, body: JSON.parse(options.body) }
    return new Response(
      JSON.stringify({
        runId,
        prnLatency: confirmed,
        userCount: 3,
        directProducerUserCount: 1,
        complianceSchemeUserCount: 2,
        users: [
          { userId: '79d0deab-c22d-4c30-8082-508ff8dc1bd7', allocations: [allocation('dp', 0)] },
          { userId: '579c319d-d552-47a2-bf4c-5a125a3183bc', allocations: [allocation('cs', 0), allocation('cs', 1)] }
        ]
      }),
      { status: 200 }
    )
  }

  try {
    process.env.LOAD_TEST_PRN_LATENCY = 'higher'
    const session = await initialiseLoadTestSession({
      mix: { userCount: 3, directProducerUserCount: 1, complianceSchemeUserCount: 2 }
    })

    assert.equal(posted.url, 'http://stub.test/admin/load-test-sessions')
    assert.deepEqual(posted.body, { runId, directProducerUserCount: 1, complianceSchemeUserCount: 2 })
    assert.equal(session.directProducerAllocations.length, 1)
    assert.equal(session.complianceSchemeAllocations.length, 2)

    const options = { mix: { userCount: 3, directProducerUserCount: 1, complianceSchemeUserCount: 2 }, exportAccountType: 'dp' }
    await assert.rejects(initialiseLoadTestSession(options), /did not confirm/)
    assert.equal(posted.body.prnLatency, 'higher')
    confirmed = 'higher'
    assert.equal((await initialiseLoadTestSession(options)).prnLatency, 'higher')
    process.env.LOAD_TEST_PRN_LATENCY = 'lower'
    await assert.rejects(initialiseLoadTestSession(options), /did not confirm/)
    process.env.LOAD_TEST_PRN_LATENCY = 'bad'
    await assert.rejects(initialiseLoadTestSession(options), /LOAD_TEST_PRN_LATENCY/)
    delete process.env.LOAD_TEST_PRN_LATENCY
    confirmed = undefined
    await initialiseLoadTestSession(options)
    assert.equal(Object.hasOwn(posted.body, 'prnLatency'), false)
  } finally {
    globalThis.fetch = previousFetch
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
