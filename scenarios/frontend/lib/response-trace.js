import { traceFields } from '../../../lib/cdp-trace.mjs'
import { baseUrl } from './config.js'

export function responseTrace(response, traceTime = Date.now()) {
  if (!response) return {}
  // The CDP proxy can return the same header twice. Playwright joins it
  // with a comma for API responses and a newline for browser responses.
  const header = response.headers()['x-cdp-request-id']
  if (!header) return {}
  const ids = header.split(/[,\n]/).map(value => value.trim())
  if (!ids.every(id => id === ids[0])) return {}
  return traceFields({ traceId: ids[0], httpStatus: response.status(), traceTime })
}

// A step can issue several navigations. A new request invalidates the previous
// response even when it fails before receiving headers.
export function trackNavigation(page) {
  let latest
  let response
  let receivedAt
  function onRequest(request) {
    if (!request.isNavigationRequest()) return
    try {
      if (request.frame() !== page.mainFrame()) return
    } catch {
      // Playwright may emit a navigation before its frame exists.
      latest = undefined
      response = undefined
      return
    }
    latest = request
    response = undefined
  }
  function onResponse(value) {
    if (value.request() === latest && !(value.status() >= 300 && value.status() < 400)) {
      response = value
      receivedAt = Date.now()
    }
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  return {
    trace() {
      if (!response || new URL(response.url()).origin !== new URL(baseUrl()).origin) return {}
      return responseTrace(response, receivedAt)
    },
    stop() {
      page.off('request', onRequest)
      page.off('response', onResponse)
    }
  }
}

export function traceLog(result) {
  const { traceId, httpStatus } = traceFields(result)
  return traceId ? ` [${httpStatus ? 'HTTP ' + httpStatus + ', ' : ''}trace.id=${traceId}]` : ''
}
