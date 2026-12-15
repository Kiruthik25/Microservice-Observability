// From the repository root, create the output directory first: mkdir -p k6/results/catalog
// k6 run -e BASE_URL=http://127.0.0.1:3000 -e RESULTS_DIR=k6/results/catalog k6/catalog-load-suite.js
// Set QUICK=1 for a short verification run and choose a new RESULTS_DIR per run.
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';

const baseUrl = (__ENV.BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const resultsDir = __ENV.RESULTS_DIR || 'k6/results/catalog';
const quick = __ENV.QUICK === '1';
const gapSeconds = quick ? 2 : 30;
const latencyLimitMs = 3000;
const stepSeconds = quick ? 5 : 120;
const breakRates = quick ? [5, 10, 15] : [5, 10, 15, 20, 25, 30, 35, 40];

if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(baseUrl)) {
  throw new Error('Use a localhost URL with an explicit port, such as a Kind port-forward.');
}

const fixed = (rate, seconds) => ({
  executor: 'constant-arrival-rate', rate, duration: `${seconds}s`,
});
const ramp = (stages, startRate = 5) => ({
  executor: 'ramping-arrival-rate', startRate,
  stages: stages.map(([seconds, target]) => ({ duration: `${seconds}s`, target })),
});
const stressStages = (quick ? [5, 10, 15] : [10, 20, 30]).flatMap((rate) => [
  [quick ? 2 : 30, rate], [quick ? 5 : 180, rate],
]);
const spikeStages = quick ? [[2, 15], [5, 15], [2, 5], [5, 5]] :
  [[1, 30], [30, 30], [1, 5], [120, 5]];
const profiles = {
  smoke: { executor: 'constant-vus', vus: 1, duration: quick ? '5s' : '30s', exec: 'smoke' },
  average: fixed(5, quick ? 8 : 600),
  soak: fixed(5, quick ? 10 : 3600),
  stress: ramp(stressStages),
  spike: ramp(spikeStages),
  breakpoint: ramp(breakRates.map((rate) => [stepSeconds, rate])),
};

const thresholds = {};
const metricChecks = {
  http_reqs: ['count>=0'],
  http_req_duration: [`p(95)<=${latencyLimitMs}`],
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
  iterations: ['count>=0'],
};

let offset = 0;
for (const [name, profile] of Object.entries(profiles)) {
  profile.startTime = `${offset}s`;
  profile.gracefulStop = '0s';
  if (profile.executor !== 'constant-vus') {
    profile.timeUnit = '1s';
    profile.preAllocatedVUs = 5;
    profile.maxVUs = quick ? 20 : 50;
    thresholds[`dropped_iterations{scenario:${name}}`] = ['count==0'];
  }
  for (const [metric, criteria] of Object.entries(metricChecks)) {
    thresholds[`${metric}{scenario:${name}}`] = criteria;
  }
  offset += durationSeconds(profile) + gapSeconds;
}
for (const [index, rate] of breakRates.entries()) {
  for (const [metric, criteria] of Object.entries(metricChecks).slice(0, 4)) {
    thresholds[`${metric}{scenario:breakpoint,step:${index + 1},target_rate:${rate}}`] = criteria;
  }
}
thresholds['http_req_failed{scenario:breakpoint}'].push({
  threshold: 'rate<0.20',
  abortOnFail: true,
  delayAbortEval: `${parseInt(profiles.breakpoint.startTime, 10) + (quick ? 5 : 10)}s`,
});

export const options = {
  scenarios: profiles,
  thresholds,
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function durationSeconds(profile) {
  return profile.stages
    ? profile.stages.reduce((total, stage) => total + parseInt(stage.duration, 10), 0)
    : parseInt(profile.duration, 10);
}

export function setup() {
  const response = http.get(`${baseUrl}/api/products?page=1&limit=12`, { timeout: '5s' });
  if (response.status !== 200) throw new Error(`Catalog preflight returned HTTP ${response.status}`);
  const ids = response.json('data.products').map((product) => product.id);
  if (!ids.length) throw new Error('Seed at least one product before running the suite.');
  return ids;
}

function request(path, name, tags) {
  return http.get(baseUrl + path, { tags: { ...tags, name }, timeout: '5s' });
}

export default function catalogIteration(ids) {
  const tags = {};
  if (exec.scenario.name === 'breakpoint') {
    const elapsedMs = Date.now() - exec.scenario.startTime;
    const index = Math.min(Math.floor(Math.max(0, elapsedMs) / (stepSeconds * 1000)), breakRates.length - 1);
    tags.step = String(index + 1);
    tags.target_rate = String(breakRates[index]);
  }

  const storefront = request('/', 'storefront', tags);
  check(storefront, {
    'storefront returns HTTP 200': (response) => response.status === 200,
    'storefront returns HTML': (response) => (response.headers['Content-Type'] || '').includes('text/html'),
  }, tags);
  const catalog = request('/api/products?page=1&limit=12', 'catalog', tags);
  check(catalog, { 'catalog returns HTTP 200': (response) => response.status === 200 }, tags);

  const id = ids[exec.scenario.iterationInTest % ids.length];
  const detail = request(`/api/products/${encodeURIComponent(id)}`, 'product detail', tags);
  check(detail, { 'product detail returns HTTP 200': (response) => response.status === 200 }, tags);
}

export function smoke(ids) {
  catalogIteration(ids);
  sleep(1);
}

function metricsFor(data, selector, metrics) {
  return Object.fromEntries(metrics.map((metric) => [
    metric, data.metrics[`${metric}{${selector}}`] || null,
  ]));
}

export function handleSummary(data) {
  const outputs = {};
  const index = {};
  for (const [name, profile] of Object.entries(profiles)) {
    const duration = durationSeconds(profile);
    const selector = `scenario:${name}`;
    const metrics = metricsFor(data, selector, [...Object.keys(metricChecks), 'dropped_iterations']);
    const requestCount = metrics.http_reqs?.values.count || 0;
    const failedThresholds = Object.entries(metrics).flatMap(([metric, entry]) =>
      Object.entries(entry?.thresholds || {}).filter(([, result]) => !result.ok)
        .map(([criterion]) => `${metric}: ${criterion}`));
    index[name] = {
      requests: requestCount,
      plannedWindowSeconds: duration,
      requestsPerSecondOverPlannedWindow: requestCount / duration,
      p95Ms: requestCount ? metrics.http_req_duration?.values['p(95)'] : null,
      failureRate: requestCount ? metrics.http_req_failed?.values.rate : null,
      droppedIterations: metrics.dropped_iterations?.values.count || 0,
      failedThresholds,
    };
    const result = { profile: name, quick, baseUrl, settings: profile, summary: index[name], metrics };
    if (name === 'breakpoint') {
      result.steps = breakRates.map((target, position) => ({
        fromIterationsPerSecond: position === 0 ? profile.startRate : breakRates[position - 1],
        targetIterationsPerSecond: target,
        metrics: metricsFor(data, `${selector},step:${position + 1},target_rate:${target}`,
          Object.keys(metricChecks).slice(0, 4)),
      }));
    }
    outputs[`${resultsDir}/${name}.json`] = JSON.stringify(result, null, 2) + '\n';
  }
  outputs[`${resultsDir}/summary.json`] = JSON.stringify({ quick, baseUrl, profiles: index }, null, 2) + '\n';
  outputs.stdout = Object.entries(index).map(([name, result]) =>
    `${name}: ${result.requests} requests, p95 ${result.p95Ms?.toFixed(2) ?? 'n/a'} ms, ` +
    `${result.failedThresholds.length} failed thresholds`).join('\n') + `\nResults: ${resultsDir}\n`;
  return outputs;
}
