import { fileURLToPath } from 'node:url'
import { loadTestUserMix } from './load-test-session.js'

export function profileAccounts(profile, env = process.env) {
  const prn = profile.startsWith('prn-obligations')
  const both = (profile === 'lighthouse' && env.LOAD_TEST_AUDIT_FROM_ALL !== 'true') ||
    ['prn-obligations', 'prn-obligations-lighthouse'].includes(profile)
  const mix = both
    ? { directProducerUserCount: 1, complianceSchemeUserCount: 1 }
    : loadTestUserMix({ countVariable: prn ? 'LOAD_TEST_PRN_USER_COUNT' : 'LOAD_TEST_USER_COUNT', env })
  const required = []
  if (mix.directProducerUserCount) required.push('EPR_USER_EMAIL', 'EPR_USER_PASSWORD', 'EPR_ORG_ID')
  if (mix.complianceSchemeUserCount) required.push('EPR_CSO_USER_EMAIL', 'EPR_CSO_USER_PASSWORD', 'WASTE_OBLIGATION_CSO_ORG_ID')
  if (['all', 'browser-load', 'unsubmitted-journey'].includes(profile) ||
      (prn && profile !== 'prn-obligations-lighthouse' && env.ENVIRONMENT !== 'local')) {
    required.push('EPR_AZURE_STUB_BASE_URL')
  }
  for (const name of required) {
    if (!env[name]) throw new Error(`${name} is required for ${profile}`)
  }
  return mix
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mix = profileAccounts(process.env.PROFILE)
  console.log(mix.directProducerUserCount + ':' + mix.complianceSchemeUserCount)
}
