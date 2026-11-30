// Read-only local benchmark. Never logs tokens, user data, SMTP settings or raw log contents.
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { JwtService } = require('@nestjs/jwt');
require('dotenv').config({ quiet: true });
const ds = require('../dist/data-source').default;
const label = process.argv[2] || 'before';
if (!['before', 'after'].includes(label) || process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local benchmark only');
let browser;
async function run() {
  await ds.initialize();
  const [admin] = await ds.query("SELECT id FROM users WHERE role='super_admin' AND status='active' LIMIT 1");
  const token = new JwtService().sign({ sub: admin.id }, { secret: process.env.JWT_SECRET.trim(), expiresIn: '15m' });
  const result = { label, measuredAt: new Date().toISOString(), environment: 'local development; not production', api: {}, browser: null, database: {} };
  const endpoints = ['dashboard', label === 'after' ? 'logs?view=recent&limit=10' : 'logs'];
  if (label === 'after') endpoints.push('logs?view=full&limit=15&page=1');
  for (const endpoint of endpoints) {
    const samples = [];
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      const response = await fetch(`http://localhost:${process.env.PORT}/api/${endpoint}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
      const body = await response.text();
      if (!response.ok) throw Error(`${endpoint} returned ${response.status}`);
      const data = JSON.parse(body);
      samples.push({ ms: +(performance.now() - start).toFixed(2), bytes: Buffer.byteLength(body), records: data.logs?.length, growthPoints: data.growth?.length, serverTiming: response.headers.get('server-timing') });
    }
    const sorted = samples.map(row => row.ms).sort((a, b) => a - b);
    result.api[endpoint] = { medianMs: sorted[3], p95Ms: sorted[6], samples };
  }
  for (const table of ['users', 'agents', 'matches', 'payments', 'contacts', 'audit_logs']) {
    const [count] = await ds.query(`SELECT COUNT(*) AS total FROM \`${table}\``);
    const indexes = await ds.query(`SHOW INDEX FROM \`${table}\``);
    result.database[table] = { rows: Number(count.total), indexes: [...new Set(indexes.map(row => row.Key_name))] };
  }
  result.database.logsExplain = await ds.query('EXPLAIN SELECT id,user,activity,module,createdAt FROM audit_logs ORDER BY createdAt DESC,id DESC LIMIT 10');
  if (process.env.PLAYWRIGHT_MODULE) {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_EXECUTABLE });
    const context = await browser.newContext();
    await context.addCookies(['management_token', 'management_client_token', 'management_role'].map(name => ({ name, value: name === 'management_role' ? 'super_admin' : token, domain: 'localhost', path: '/' })));
    const page = await context.newPage();
    const requests = [];
    page.on('request', request => { const url = new URL(request.url()); requests.push({ path: url.pathname, dashboard: url.pathname === '/api/dashboard', logs: url.pathname === '/api/logs', rsc: request.headers().rsc === '1' || url.searchParams.has('_rsc') }); });
    await page.goto('http://localhost:3009/super-admin', { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.getByRole('heading', { name: 'Dashboard Overview', exact: true }).waitFor({ timeout: 60000 });
    await page.waitForTimeout(12000);
    const initial = { total: requests.length, dashboard: requests.filter(row => row.dashboard).length, logs: requests.filter(row => row.logs).length, rsc: requests.filter(row => row.rsc).length };
    for (let i = 0; i < 3; i++) { await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); }); await page.waitForTimeout(700); }
    await page.waitForTimeout(2000);
    result.browser = { observation: '12 seconds after heading, then three focus/visibility pairs; fresh browser, development build', initial, afterFocus: { total: requests.length, dashboard: requests.filter(row => row.dashboard).length, logs: requests.filter(row => row.logs).length, rsc: requests.filter(row => row.rsc).length }, resources: [...new Set(requests.filter(row => row.rsc).map(row => row.path))] };
    await browser.close(); browser = null;
  }
  const target = path.resolve(__dirname, '../../docs', `super-admin-performance-${label}.json`);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ report: target, api: Object.fromEntries(Object.entries(result.api).map(([key, value]) => [key, { medianMs: value.medianMs, p95Ms: value.p95Ms, bytes: value.samples[0].bytes }])), browser: result.browser }, null, 2));
}
run().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => { await browser?.close(); if (ds.isInitialized) await ds.destroy(); });
