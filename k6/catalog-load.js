import { check, sleep } from 'k6';
import http from 'k6/http';

const baseUrl = (__ENV.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const includeNotFound = __ENV.INCLUDE_NOT_FOUND === '1';

export const options = {
  vus: Number(__ENV.VUS || 5),
  duration: __ENV.DURATION || '2m',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const storefront = http.get(`${baseUrl}/`, {
    tags: { name: 'GET /' },
  });
  check(storefront, {
    'storefront returns HTTP 200': (response) => response.status === 200,
    'storefront serves HTML': (response) =>
      (response.headers['Content-Type'] || '').includes('text/html'),
  });

  const catalog = http.get(`${baseUrl}/api/products?page=1&limit=12`, {
    tags: { name: 'GET /api/products' },
  });

  if (check(catalog, { 'catalog returns HTTP 200': (response) => response.status === 200 })) {
    const products = catalog.json('data.products');
    if (Array.isArray(products) && products.length > 0) {
      const product = products[Math.floor(Math.random() * products.length)];
      const detail = http.get(`${baseUrl}/api/products/${encodeURIComponent(product.id)}`, {
        tags: { name: 'GET /api/products/:id' },
      });
      check(detail, { 'product details return HTTP 200': (response) => response.status === 200 });
    }
  }

  if (includeNotFound && __ITER % 20 === 0) {
    const missing = http.get(`${baseUrl}/api/k6-not-found`, {
      tags: { name: 'GET /api/k6-not-found' },
      responseCallback: http.expectedStatuses(404),
    });
    check(missing, { 'unknown API path returns HTTP 404': (response) => response.status === 404 });
  }

  sleep(1);
}
