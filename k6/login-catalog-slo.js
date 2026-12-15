// Smoke: k6 run -e BASE_URL=http://127.0.0.1:3000 k6/login-catalog-slo.js
// Exact checks: start k6/login-catalog-slo-fixture.cjs and run with SLO_PROFILE=counts or latency.
import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';
import exec from 'k6/execution';

const profile = __ENV.SLO_PROFILE || 'smoke';
const base = (__ENV.BASE_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '');
const fixture = profile !== 'smoke';
const loginUrl = __ENV.LOGIN_URL || `${base}/api/auth/login`;
const productsUrl = (__ENV.PRODUCTS_URL || `${base}/api/products`).replace(/\/+$/, '');
const email = __ENV.LOGIN_EMAIL || 'k6-slo@example.test';
const password = __ENV.LOGIN_PASSWORD || 'demo';
const latencySli = new Rate('product_within_3s');
const histogram = 'product_api_request_duration_seconds';
const productCounter = 'product_api_requests_total';
const loginCounter = 'auth_login_attempts_total';
const byOutcome = (metric, outcome, operation) => ({
  metric, labels: operation ? { operation, outcome } : { outcome },
});

const counts = [
  ['list_products', 'success', 5000, '', 200],
  ['list_products', 'system_failure', 10, '', 500],
  ['get_product', 'success', 4000, '/fixture-product', 200],
  ['get_product', 'system_failure', 5, '/fixture-product', 500],
  ['search_products', 'success', 1000, '/search?q=demo', 200],
  ['search_products', 'rejected', 20, '/search', 400],
];
const latencies = [[50, 6000], [150, 2500], [250, 1200], [400, 200], [800, 100]];
const jobs = profile === 'counts' ? counts.map(([, , count, path, status]) =>
  ({ count, path, status, fail: status === 500 })) :
  latencies.map(([ms, count]) => ({ count, path: '', status: 200, ms }));
const iterations = fixture ? jobs.reduce((sum, job) => sum + job.count, 0) : Number(__ENV.ITERATIONS || 20);
const vus = Number(__ENV.VUS || (fixture ? 20 : 2));

if (!['smoke', 'counts', 'latency'].includes(profile)) throw new Error('Unknown SLO_PROFILE');
if (fixture && (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base) || __ENV.LOGIN_URL || __ENV.PRODUCTS_URL)) {
  throw new Error('Deterministic profiles require the local SLO fixture and its default routes');
}

export const options = {
  scenarios: {
    slo: { executor: 'shared-iterations', vus, iterations, maxDuration: '10m' },
  },
  thresholds: {
    checks: ['rate==1'],
    ...(fixture ? {} : { product_within_3s: ['rate>=0.95'] }),
  },
};

function checkStatus(response, status, name) {
  return check(response, { [`${name} returns ${status}`]: (res) => res.status === status });
}

function login(candidatePassword, status, headers = {}) {
  const response = http.post(loginUrl, JSON.stringify({ email, password: candidatePassword }), {
    headers: { 'Content-Type': 'application/json', ...headers },
    tags: { name: 'login' },
    responseCallback: http.expectedStatuses(status),
  });
  const passed = checkStatus(response, status, 'Login') && (status !== 200 ||
    check(response, { 'Login returns a token': (res) => Boolean(res.json('token')) }));
  return { passed, response };
}

function product(path, status, name, headers = {}) {
  const response = http.get(productsUrl + path, {
    headers, tags: { name }, responseCallback: http.expectedStatuses(status), timeout: '10s',
  });
  checkStatus(response, status, name);
  if (!fixture && (status === 200 || response.status >= 500 || response.status === 0)) {
    latencySli.add(response.status !== 0 && response.timings.duration <= 3000);
  }
  return response;
}

function readMetrics() {
  const response = http.get(`${base}/metrics`);
  if (response.status !== 200) throw new Error(`Fixture scrape failed with HTTP ${response.status}`);
  return response.body;
}

export function setup() {
  if (fixture) {
    const ready = http.get(`${base}/__slo_fixture`);
    if (ready.status !== 200 || ready.body !== 'boutique-slo-fixture') throw new Error('Start the local SLO fixture first');
    return { baseline: readMetrics() };
  }
  const { passed, response } = login(password, 200);
  if (!passed) {
    const reason = response.status === 200 ? 'HTTP 200 without a login token' :
      response.status ? `HTTP ${response.status}` : response.error || 'no HTTP response';
    throw new Error(`Login setup failed for POST ${loginUrl}: ${reason}`);
  }
  const catalog = product('?limit=1', 200, 'List products');
  const id = __ENV.PRODUCT_ID || (catalog.status === 200 && catalog.json('data.products.0.id'));
  if (!id) throw new Error('Seed a product or provide PRODUCT_ID');
  return { id };
}

export default function (data) {
  if (fixture) {
    let index = exec.scenario.iterationInTest;
    for (const job of jobs) {
      if (index < job.count) {
        const headers = {};
        if (job.fail) headers['X-SLO-Fixture-Fail'] = '1';
        if (job.ms) headers['X-SLO-Fixture-Ms'] = String(job.ms);
        product(job.path, job.status, job.path || 'List products', headers);
        return;
      }
      index -= job.count;
    }
    throw new Error('Iteration exceeds configured job count');
  }
  login(password, 200);
  login(`${password}-invalid`, 401);
  const catalog = product('?limit=1', 200, 'List products');
  check(catalog, { 'List returns a product array': (res) => res.status === 200 && Array.isArray(res.json('data.products')) });
  const detail = product(`/${encodeURIComponent(data.id)}`, 200, 'Get product');
  check(detail, { 'Detail returns the requested ID': (res) => res.status === 200 && String(res.json('data.id')) === String(data.id) });
  product('/00000000-0000-0000-0000-000000000000', 404, 'Missing product');
  const search = product(`/search?q=${encodeURIComponent(__ENV.SEARCH_QUERY || 'demo')}`, 200, 'Search products');
  check(search, { 'Search returns an array': (res) => res.status === 200 && Array.isArray(res.json()) });
  product('/search', 400, 'Missing search query');
}

function value(body, { metric, labels }) {
  const prefix = `${metric}{`;
  const line = body.split('\n').find((entry) => entry.startsWith(prefix) &&
    Object.entries(labels).every(([label, item]) => entry.includes(`${label}="${item}"`)));
  if (!line) throw new Error(`Missing metric ${metric} ${JSON.stringify(labels)}`);
  return Number(line.slice(line.indexOf('}') + 1).trim());
}

export function teardown({ baseline } = {}) {
  if (!fixture) return;
  const expected = [];
  if (profile === 'counts') {
    login(password, 200);
    login(`${password}-invalid`, 401);
    login(password, 500, { 'X-SLO-Fixture-Fail': '1' });
    for (const [operation, outcome, count] of counts) expected.push([byOutcome(productCounter, outcome, operation), count]);
    for (const outcome of ['success', 'system_failure', 'rejected']) expected.push([byOutcome(loginCounter, outcome), 1]);
  } else {
    product('/search?q=demo', 200, 'At latency limit', { 'X-SLO-Fixture-Ms': '3000' });
    product('/search?q=demo', 200, 'Over latency limit', { 'X-SLO-Fixture-Ms': '3001' });
    for (const [le, count] of [['0.1', 6000], ['0.2', 8500], ['0.3', 9700], ['0.5', 9900], ['1', 10000], ['+Inf', 10000]]) {
      expected.push([{ ...byOutcome(`${histogram}_bucket`, 'success', 'list_products'),
        labels: { operation: 'list_products', outcome: 'success', le } }, count]);
    }
    expected.push([byOutcome(`${histogram}_count`, 'success', 'list_products'), 10000]);
    expected.push([{ metric: `${histogram}_bucket`, labels: { operation: 'search_products', outcome: 'success', le: '3' } }, 1]);
    expected.push([byOutcome(`${histogram}_count`, 'success', 'search_products'), 2]);
  }
  const after = readMetrics();
  for (const [sample, count] of expected) {
    const actual = value(after, sample) - value(baseline, sample);
    if (actual !== count) throw new Error(`${sample.metric} ${JSON.stringify(sample.labels)}: expected ${count}, got ${actual}`);
    console.log(`${sample.metric} ${JSON.stringify(sample.labels)} = ${actual}`);
  }
}
