#!/usr/bin/env node
/**
 * Load test (Phase 10): concurrent clients hitting read endpoints for a fixed
 * time, reporting latency percentiles and errors per endpoint.
 *
 *   node scripts/load-test.mjs --url http://localhost:3000 \
 *     --email someone@example.com --password '...' \
 *     --concurrency 20 --seconds 30
 *
 * Run against a deployment with RATE_LIMIT_ENABLED=false — the per-user
 * budget is the thing being bypassed, not measured. Endpoints that call a
 * paid model are deliberately not in the default set.
 */
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    email: { type: 'string' },
    password: { type: 'string' },
    concurrency: { type: 'string', default: '20' },
    seconds: { type: 'string', default: '30' },
  },
});
if (!values.email || !values.password) {
  console.error('usage: load-test.mjs --email <email> --password <password> [--url] [--concurrency] [--seconds]');
  process.exit(2);
}

const base = `${values.url.replace(/\/$/, '')}/api/v1`;
const login = await fetch(`${base}/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: values.email, password: values.password }),
});
if (!login.ok) {
  console.error(`login failed: ${login.status} ${await login.text()}`);
  process.exit(1);
}
const { accessToken } = await login.json();

const queries = ['runbook', 'billing migration', 'quarterly report', 'certificate renewal', 'onboarding'];
const endpoints = [
  { name: 'GET /dashboard', path: () => '/dashboard' },
  { name: 'GET /search', path: () => `/search?q=${encodeURIComponent(queries[Math.floor(Math.random() * queries.length)])}` },
  { name: 'GET /tasks', path: () => '/tasks?limit=20' },
];

const samples = new Map(endpoints.map((endpoint) => [endpoint.name, { times: [], errors: 0 }]));
const deadline = Date.now() + Number(values.seconds) * 1000;

const client = async () => {
  while (Date.now() < deadline) {
    const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)];
    const started = performance.now();
    try {
      const response = await fetch(`${base}${endpoint.path()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      await response.arrayBuffer();
      const record = samples.get(endpoint.name);
      if (response.ok) record.times.push(performance.now() - started);
      else record.errors += 1;
    } catch {
      samples.get(endpoint.name).errors += 1;
    }
  }
};

const started = Date.now();
await Promise.all(Array.from({ length: Number(values.concurrency) }, client));
const elapsed = (Date.now() - started) / 1000;

const percentile = (sorted, p) => (sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);
const rows = [...samples].map(([name, { times, errors }]) => {
  const sorted = [...times].sort((a, b) => a - b);
  return {
    endpoint: name,
    requests: times.length + errors,
    'req/s': (times.length / elapsed).toFixed(1),
    'p50 ms': percentile(sorted, 50).toFixed(1),
    'p95 ms': percentile(sorted, 95).toFixed(1),
    'p99 ms': percentile(sorted, 99).toFixed(1),
    errors,
  };
});
console.log(`${values.concurrency} concurrent clients for ${elapsed.toFixed(0)}s against ${values.url}`);
console.table(rows);
process.exit(rows.some((row) => row.errors > 0) ? 1 : 0);
