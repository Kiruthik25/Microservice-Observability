import http from 'k6/http';
import { check, sleep } from 'k6';

const baseUrl = (__ENV.BASE_URL || 'http://127.0.0.1:13002').replace(/\/+$/, '');
const email = __ENV.LOGIN_EMAIL || 'k6-login@example.test';
const password = __ENV.LOGIN_PASSWORD || 'demo';

export const options = {
  vus: 10,
  iterations: 20,
  thresholds: {
    checks: ['rate==1'],
  },
};

function login(candidatePassword, expectedStatus) {
  const response = http.post(
    `${baseUrl}/login`,
    JSON.stringify({ email, password: candidatePassword }),
    {
      headers: { 'Content-Type': 'application/json' },
      responseCallback: http.expectedStatuses(expectedStatus),
    },
  );

  check(response, {
    [`login returns ${expectedStatus}`]: (res) => res.status === expectedStatus,
  });
  return response;
}

export function setup() {
  // Create or verify the demo account before concurrent login requests begin.
  const response = login(password, 200);
  if (response.status !== 200) {
    const reason = response.status ? `HTTP ${response.status}` : response.error || 'no HTTP response';
    throw new Error(`Login setup failed for POST ${baseUrl}/login: ${reason}`);
  }
}

export default function () {
  for (let attempt = 0; attempt < 9; attempt++) {
    login(password, 200);
  }
  login(`${password}-invalid`, 401);
  sleep(1);
}
