import test from 'node:test'
import assert from 'node:assert/strict'
import { profileAccounts } from './profile-accounts.js'

const dp = { EPR_USER_EMAIL: 'a', EPR_USER_PASSWORD: 'b', EPR_ORG_ID: 'c' }
const cso = { EPR_CSO_USER_EMAIL: 'a', EPR_CSO_USER_PASSWORD: 'b', WASTE_OBLIGATION_CSO_ORG_ID: 'c' }
const base = { EPR_AZURE_STUB_BASE_URL: 'http://stub', LOAD_TEST_PRN_USER_COUNT: '4' }

test('browser profiles and all validate only active roles', () => {
  for (const profile of ['prn-obligations-browser-load', 'browser-load', 'all']) {
    const producer = profileAccounts(profile, { ...base, ...dp, LOAD_TEST_CSO_PERCENTAGE: '0' })
    assert.equal(producer.complianceSchemeUserCount, 0)
    const scheme = profileAccounts(profile, { ...base, ...cso, LOAD_TEST_CSO_PERCENTAGE: '100' })
    assert.equal(scheme.directProducerUserCount, 0)
    assert.throws(() => profileAccounts(profile, { ...base, ...cso }), /EPR_USER_EMAIL/)
  }
  assert.equal(profileAccounts('prn-obligations-browser-load', { ...base, ...dp, ...cso }).complianceSchemeUserCount, 3)
})

test('explicit audits require both sets of credentials', () => {
  for (const profile of ['lighthouse', 'prn-obligations', 'prn-obligations-lighthouse']) {
    assert.throws(() => profileAccounts(profile, { ...base, ...dp, LOAD_TEST_CSO_PERCENTAGE: '0' }), /EPR_CSO_USER_EMAIL/)
  }
})
