// K6 scenario option objects matching the CSoC review load model.
// Rates use timeUnit: '1m' so the numbers here match the review verbatim.

export const SCENARIO_A = {
  executor: 'constant-arrival-rate',
  rate: 10,
  timeUnit: '1m',
  duration: '5m',
  preAllocatedVUs: 5,
  maxVUs: 20,
};

export const SCENARIO_B = {
  executor: 'constant-arrival-rate',
  rate: 40,
  timeUnit: '1m',
  duration: '15m',
  preAllocatedVUs: 5,
  maxVUs: 20,
};

export const SPIKE = {
  executor: 'ramping-arrival-rate',
  startRate: 0,
  timeUnit: '1m',
  preAllocatedVUs: 20,
  maxVUs: 60,
  stages: [
    { target: 240, duration: '5s' },
    { target: 240, duration: '10s' },
    { target: 0, duration: '5s' },
    { target: 0, duration: '1m' },
  ],
};

export const CAPACITY = {
  executor: 'ramping-arrival-rate',
  startRate: 20,
  timeUnit: '1m',
  preAllocatedVUs: 10,
  maxVUs: 40,
  stages: [
    { target: 20, duration: '2m' },
    { target: 40, duration: '2m' },
    { target: 60, duration: '2m' },
    { target: 80, duration: '2m' },
    { target: 100, duration: '2m' },
    { target: 120, duration: '2m' },
  ],
};

// 2-hour soak at Scenario A load. Purpose: catch memory leaks and connection
// pool exhaustion that a short burst test wouldn't reveal.
//
// LOCAL ONLY — not for the CDP pipeline. Excluded from TEST_SCENARIO=all and
// hard-blocked by entrypoint.sh when CI=true. Run locally with:
//   TEST_SCENARIO=create-compliance-declaration/soak.js ./scenarios/backend/entrypoint.sh
export const SOAK = {
  executor: 'constant-arrival-rate',
  rate: 10,
  timeUnit: '1m',
  duration: '2h',
  preAllocatedVUs: 10,
  maxVUs: 40,
};

// Overrides for the create-compliance-declaration write path — each iteration
// runs POST + PATCH + GET, so needs more headroom than the read endpoints.
export const WRITE_VU_OVERRIDES = {
  scenarioA: { preAllocatedVUs: 5, maxVUs: 20 },
  scenarioB: { preAllocatedVUs: 10, maxVUs: 40 },
  spike: { preAllocatedVUs: 20, maxVUs: 60 },
  capacity: { preAllocatedVUs: 20, maxVUs: 60 },
};

// Reads get shorter durations so the whole TEST_SCENARIO=all pass fits inside
// CDP's 2h pipeline timeout. The review's model is scoped to the submission
// endpoint (kept at full durations); reads are proportional coverage.
export const READ_DURATION_OVERRIDES = {
  scenarioA: { duration: '3m' },
  scenarioB: { duration: '5m' },
};

export const READ_CAPACITY = {
  ...CAPACITY,
  stages: [
    { target: 40, duration: '2m' },
    { target: 80, duration: '2m' },
    { target: 120, duration: '2m' },
  ],
};

// Derive the http_reqs floor from the configured rate so the threshold cannot
// go stale like the rate>=19 one on get-compliance-declarations/load.js.
function reqsPerSecFloor(ratePerMin) {
  return ((ratePerMin / 60) * 0.95).toFixed(3);
}

// Rotate across the whole scenario. A new VU must not restart the query mix.
export function pollingVariant(iterationInTest) {
  return iterationInTest % 4;
}

// Every arrival-rate workload must deliver all scheduled starts, even when
// its response checks tolerate some transient errors.
export function constantThresholds(ratePerMin, p95Ms = 2000) {
  return {
    http_req_duration: [`p(95)<${p95Ms}`],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    http_reqs: [`rate>=${reqsPerSecFloor(ratePerMin)}`],
    iteration_duration: ['p(95)<3000'],
    dropped_iterations: ['count==0'],
  };
}

export function spikeThresholds(p95Ms = 2000) {
  return {
    http_req_duration: [`p(95)<${p95Ms * 2}`],
    http_req_failed: ['rate<0.05'],
    checks: ['rate>0.9'],
    dropped_iterations: ['count==0'],
  };
}

export const capacityThresholds = {
  checks: ['rate>0.5'],
  dropped_iterations: ['count==0'],
};

// Soak runs for 2h — tolerate a handful of transient blips (network hiccups,
// brief upstream latency spikes) over that window rather than failing on the
// first hiccup. p(95) stays at the compliance-critical write-path SLA so a
// creeping degradation from a leak still trips the run.
export function soakThresholds(ratePerMin, p95Ms = 1000) {
  return {
    http_req_duration: [`p(95)<${p95Ms}`],
    http_req_failed: ['rate<0.005'],
    checks: ['rate>0.995'],
    http_reqs: [`rate>=${reqsPerSecFloor(ratePerMin)}`],
    iteration_duration: ['p(95)<3000'],
    dropped_iterations: ['count==0'],
  };
}
