// Only retain CDP's opaque request ID, timestamp and HTTP status, never arbitrary headers.
export function traceFields({ traceId, httpStatus, traceTime } = {}) {
  if (typeof traceId !== 'string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(traceId) ||
      !/[1-9a-f]/i.test(traceId)) return {}
  const fields = { traceId }
  if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) fields.httpStatus = httpStatus
  if (Number.isSafeInteger(traceTime) && traceTime > 0 && traceTime < 8640000000000000 - 3600000) fields.traceTime = traceTime
  return fields
}
