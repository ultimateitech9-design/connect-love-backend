// Real admin authentication, mocked account creation. No real accounts are created.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
require('dotenv').config({ quiet: true });
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
let db, browser;
async function run() {
  if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
  db = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const [accounts] = await db.query("SELECT MIN(id) AS id,role FROM users WHERE status='active' AND role IN ('super_admin','admin','user') GROUP BY role");
  const jwt = new JwtService({ secret: process.env.JWT_SECRET.trim() });
  const token = account => jwt.sign({ sub: account.id }, { expiresIn: '10m' });
  for (const account of accounts.filter(item => ['admin', 'user'].includes(item.role))) {
    for (const role of ['agent', 'super_admin']) {
      const response = await fetch(`http://localhost:${process.env.PORT}/admin/management-users`, { method: 'POST', headers: { Authorization: `Bearer ${token(account)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Denied test account', email: `${randomUUID()}@example.test`, password: 'Temporary-test-only-123!', role }) });
      assert.equal(response.status, 403, 'lower-role callers cannot create privileged accounts');
    }
  }
  const adminToken = token(accounts.find(item => item.role === 'super_admin'));
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE } : {}) });
  const context = await browser.newContext();
  await context.addCookies(['management_token', 'management_client_token', 'management_role'].map(name => ({ name, value: name === 'management_role' ? 'super_admin' : adminToken, domain: 'localhost', path: '/' })));
  const page = await context.newPage();
  let users = [], created = [];
  await page.route('**/api/users?**', route => route.fulfill({ json: { users, total: users.length, page: 1, limit: 100, hasMore: false }, headers: { 'Access-Control-Allow-Origin': 'http://localhost:3009', 'Access-Control-Allow-Headers': '*' } }));
  await page.route('**/admin/management-users', async route => {
    const headers = { 'Access-Control-Allow-Origin': 'http://localhost:3009', 'Access-Control-Allow-Headers': '*' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ json: {}, headers });
    assert.equal(route.request().method(), 'POST');
    const body = route.request().postDataJSON(); created.push(body);
    assert(['agent', 'super_admin'].includes(body.role));
    const user = { id: randomUUID(), ...body, password: undefined, account: 'platinum', city: '', joined: new Date().toISOString(), lastActive: new Date().toISOString(), status: 'active', isVerified: true };
    if (body.role !== 'agent') users.push(user);
    await new Promise(resolve => setTimeout(resolve, 80));
    const agent = body.role === 'agent';
    return route.fulfill({ headers, json: { user, message: agent ? 'Agent ID created successfully.' : 'Management ID created successfully.', loginPath: agent ? '/coordinator/login' : '/management/super-admin', dashboardPath: agent ? '/coordinator/dashboard' : '/super-admin' } });
  });
  await page.goto('http://localhost:3009/super-admin/users');
  await page.getByRole('button', { name: 'Create ID', exact: true }).click();
  const form = page.locator('form').filter({ has: page.getByPlaceholder('Repeat password', { exact: true }) });
  for (const [index, role] of ['Agent', 'Super Admin'].entries()) {
    if (index) await page.getByRole('button', { name: 'Create ID', exact: true }).click();
    await form.getByPlaceholder('Full name', { exact: true }).fill(`Test ${role}`);
    await form.getByPlaceholder('name@company.com', { exact: true }).fill(`created-${index}@example.test`);
    await form.getByPlaceholder('Minimum 8 characters', { exact: true }).fill('Temporary-test-only-123!');
    await form.getByPlaceholder('Repeat password', { exact: true }).fill('Temporary-test-only-123!');
    await form.getByLabel('Account Role', { exact: true }).selectOption(role);
    const path = role === 'Agent' ? '/coordinator/login' : '/management/super-admin';
    await form.getByText(`This ID can sign in at ${path} and access its dashboard.`, { exact: false }).waitFor();
    await form.getByRole('button', { name: 'Create ID', exact: true }).evaluate(button => { button.click(); button.click(); });
    await form.waitFor({ state: 'detached' });
    assert.equal(created.length, index + 1, 'duplicate click creates only one request');
    assert.equal(created[index].role, role === 'Agent' ? 'agent' : 'super_admin');
    assert.equal(await page.getByRole('link', { name: `${role} login`, exact: true }).getAttribute('href'), path);
    if (!index) await page.getByRole('link', { name: 'Manage this ID under Registered Agents', exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Create ID', exact: true }).click();
  assert.equal(await form.getByPlaceholder('Minimum 8 characters', { exact: true }).inputValue(), '', 'creation clears password');
  console.log('PASS: role choices, correct create payloads, dashboard login links, agent management link, duplicate submission guard, cleared credentials, live lower-role authorization. Account creation mocked.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await browser?.close(); await db?.end(); });
