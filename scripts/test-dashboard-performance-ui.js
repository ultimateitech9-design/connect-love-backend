// Read-only dashboard HTTP checks; browser API failures/data are isolated mocks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JwtService } = require('@nestjs/jwt');
require('dotenv').config({ quiet: true });
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
let db, browser;
async function run() {
  if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
  const base = `http://localhost:${process.env.PORT}/api`;
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  db = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const [accounts] = await db.query("SELECT MIN(id) AS id,role FROM users WHERE role IN ('super_admin','admin') AND status='active' GROUP BY role");
  const jwt = new JwtService({ secret: process.env.JWT_SECRET.trim() });
  const token = account => jwt.sign({ sub: account.id }, { expiresIn: '10m' });
  const root = accounts.find(account => account.role === 'super_admin');
  const headers = { Authorization: `Bearer ${token(root)}` };
  for (const path of ['/dashboard', '/logs?view=recent&limit=10']) {
    assert.equal((await fetch(base + path)).status, 401);
    const allowed = await fetch(base + path, { headers }); assert.equal(allowed.status, 200);
    assert(allowed.headers.get('server-timing')?.includes('auth;dur='));
    assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
  }
  const admin = accounts.find(account => account.role === 'admin');
  if (admin) assert.equal((await fetch(`${base}/logs?view=recent&limit=10`, { headers: { Authorization: `Bearer ${token(admin)}` } })).status, 403, 'warm log cache never bypasses role checks');
  assert.equal((await fetch(`${base}/logs?limit=1000`, { headers })).status, 400);
  assert(!fs.readFileSync('../connect-love-fronted/src/components/admin/AdminLayout.tsx', 'utf8').includes('router.prefetch'), 'sidebar never eagerly prefetches heavy routes');
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const rootToken = token(root);
  await context.addCookies(['management_token', 'management_client_token', 'management_role'].map(name => ({ name, value: name === 'management_role' ? 'super_admin' : rootToken, domain: 'localhost', path: '/' })));
  const page = await context.newPage(); page.setDefaultNavigationTimeout(120000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let dashboardCalls = 0, recentCalls = 0, failStats = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  const fullRequests = [];
  const recent = Array.from({ length: 10 }, (_, index) => ({ id: String(index), activity: `Activity ${index}`, module: 'Authentication', createdAt: new Date(Date.now() - index * 1000).toISOString() }));
  await page.route('**/api/dashboard', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ json: {}, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } });
    dashboardCalls++; await gate;
    return route.fulfill({ status: failStats ? 503 : 200, json: failStats ? { message: 'Temporary stats problem' } : { stats: [{ label: 'Total Users', value: '42', delta: '+10%' }], growth: [{ month: '2025-01', m: 'Jan 25', users: 10, matches: 2 }, { month: '2026-01', m: 'Jan 26', users: 32, matches: 9 }], access: { activeSessions: 1, permissions: 32 } }, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } });
  });
  await page.route('**/api/logs?**', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ json: {}, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } });
    const url = new URL(route.request().url());
    if (url.searchParams.get('view') === 'recent') { recentCalls++; assert.equal(url.searchParams.get('limit'), '10'); return route.fulfill({ json: { logs: recent }, headers: { 'Access-Control-Allow-Origin': '*' } }); }
    fullRequests.push(url.searchParams.toString());
    const current = Number(url.searchParams.get('page') || 1), search = url.searchParams.get('search');
    return route.fulfill({ json: { logs: Array.from({ length: search ? 1 : 15 }, (_, index) => ({ id: String((current - 1) * 15 + index), user: search ? 'Needle user' : `User ${(current - 1) * 15 + index}`, role: 'user', ipAddress: '127.0.0.1', activity: 'Logged in', action: 'Active', device: 'Test', loginAt: new Date().toISOString(), createdAt: new Date().toISOString(), durationSeconds: 60 })), total: search ? 1 : 30, page: current, limit: 15, summary: { totalSessions: 30, activeSessions: 30, completedSessions: 0, totalUsageSeconds: 1800 } }, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.goto('http://localhost:3009/super-admin', { waitUntil: 'domcontentloaded' });
  await page.getByText('Activity 0', { exact: true }).waitFor();
  await page.getByText('Loading growth...', { exact: true }).waitFor();
  assert.equal(dashboardCalls, 1); assert.equal(recentCalls, 1, 'StrictMode mounts are coalesced');
  release(); await page.getByText('42', { exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.recharts-area-curve')].length === 2);
  for (const d of await page.locator('.recharts-area-curve').evaluateAll(nodes => nodes.map(node => node.getAttribute('d')))) assert(d && !d.includes('NaN'));
  for (let index = 0; index < 3; index++) await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(300); assert.equal(dashboardCalls, 1); assert.equal(recentCalls, 1);
  failStats = true;
  await page.waitForTimeout(15500);
  await page.bringToFront();
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForTimeout(500);
  assert.equal(dashboardCalls, 2, 'expired cache starts exactly one background request');
  await page.getByRole('alert').filter({ hasText: 'Temporary stats problem' }).waitFor();
  assert(await page.getByText('42', { exact: true }).isVisible(), 'failed background refresh retains previous cards');
  assert.equal(await page.locator('.recharts-area-curve').count(), 2, 'failed refresh retains the chart');
  assert.equal(dashboardCalls, 2);
  await page.goto('http://localhost:3009/super-admin/logs', { waitUntil: 'domcontentloaded' });
  await page.getByText('User 0', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByText('User 15', { exact: true }).waitFor();
  await page.getByPlaceholder('Search user, role, IP...', { exact: true }).fill('needle');
  await page.getByText('Needle user', { exact: true }).waitFor();
  assert(fullRequests.some(query => query.includes('page=2') && query.includes('limit=15')));
  assert(fullRequests.some(query => query.includes('page=1') && query.includes('search=needle')));
  assert.deepEqual(errors, []);
  console.log('PASS: live authorization/timing headers, no sidebar prefetch, deduped StrictMode/focus reads, independent activity/cards, real chart paths, retained stale data on errors, full logs pagination/search. All browser data mocked; no real writes.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await browser?.close(); await db?.end(); });
