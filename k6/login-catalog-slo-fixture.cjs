// Run with Node and the compiled service directories as the two arguments.
const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const { createRequire } = require('node:module');

if (process.argv.length !== 4) throw new Error('Pass the auth and product-service dist directories');

const authDir = path.resolve(process.argv[2]);
const productDir = path.resolve(process.argv[3]);
const requireAuth = createRequire(path.join(authDir, 'index.js'));
const requireProduct = createRequire(path.join(productDir, 'index.js'));
const express = requireAuth('express');
const bcrypt = requireAuth('bcryptjs');
const timing = new AsyncLocalStorage();
const actualClock = process.hrtime.bigint;
process.hrtime.bigint = () => timing.getStore()?.now ?? actualClock();

function databaseContext() {
  const context = timing.getStore();
  if (context.fail) throw new Error('Simulated database failure');
  return context;
}

const pool = () => ({ totalCount: 0, idleCount: 0, waitingCount: 0 });
const authDb = requireAuth('./database/connection');
const productDb = requireProduct('./database/connection');
const demoHash = bcrypt.hashSync('demo', 4);
authDb.getPool = pool;
authDb.query = async () => {
  databaseContext();
  return { rows: [{ id: 'fixture-user', password_hash: demoHash, role: 'customer' }] };
};
productDb.getPool = pool;
productDb.query = async (sql, args = []) => {
  const context = databaseContext();
  context.now = context.duration;
  if (sql.startsWith('SELECT COUNT')) return { rows: [{ total: '1' }] };
  if (args.includes('00000000-0000-0000-0000-000000000000')) return { rows: [] };
  return { rows: [{ id: 'fixture-product', name: 'Demo product' }] };
};

const { app: auth } = requireAuth('./index');
const authMetrics = requireAuth('./metrics').register;
const productMetrics = requireProduct('./metrics');
const product = express();
productMetrics.setupMetrics(product, { serviceName: 'product-service' });
product.use(requireProduct('./routes/products').default);
const app = express();

app.get('/__slo_fixture', (_req, res) => res.send('boutique-slo-fixture'));
app.get('/metrics', async (_req, res) => {
  const [login, catalog] = await Promise.all([authMetrics.metrics(), productMetrics.register.metrics()]);
  // The two registries share generic HTTP and process metrics.
  const metrics = [login, catalog].flatMap((body, i) => body.split('\n').filter((line) => {
    const prefix = i === 0 ? 'auth_login_' : 'product_api_';
    return line.startsWith(prefix) || line.startsWith('# HELP ' + prefix) || line.startsWith('# TYPE ' + prefix);
  }));
  res.type(authMetrics.contentType).send(metrics.join('\n') + '\n');
});
app.use((req, _res, next) => timing.run({
  now: 0n,
  duration: BigInt(req.get('X-SLO-Fixture-Ms') || '50') * 1000000n,
  fail: req.get('X-SLO-Fixture-Fail') === '1',
}, next));
app.use('/api/auth', auth);
app.use('/api/products', product);

app.listen(Number(process.env.FIXTURE_PORT || 18080), process.env.FIXTURE_HOST || '127.0.0.1');
