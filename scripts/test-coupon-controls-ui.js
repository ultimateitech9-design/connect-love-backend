// Browser requests that mutate coupons are intercepted. No real coupon changes.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
require('dotenv').config({ quiet: true });
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
let db, browser;
async function run() {
  if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
  db = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const [users] = await db.query("SELECT id FROM users WHERE role='super_admin' AND status='active' LIMIT 1");
  const token = new JwtService().sign({ sub: users[0].id }, { secret: process.env.JWT_SECRET.trim(), expiresIn: '10m' });
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE } : {}) });
  const context = await browser.newContext();
  await context.addCookies(['management_token', 'management_client_token', 'management_role'].map(name => ({ name, value: name === 'management_role' ? 'super_admin' : token, domain: 'localhost', path: '/' })));
  const page = await context.newPage();
  let coupons = ['USEDTEST', 'UNUSEDTEST'].map((code, i) => ({ id: randomUUID(), code, discountPercent: 30, applicablePlan: 'all', expiresAt: null, maxUses: null, usedCount: i === 0 ? 2 : 0, active: true, createdAt: new Date().toISOString() }));
  let patches = 0, deletions = 0, failDelete = false;
  await page.route('**/api/coupons**', async route => {
    const req = route.request();
    const json = value => route.fulfill({ json: value, headers: { 'Access-Control-Allow-Origin': 'http://localhost:3009', 'Access-Control-Allow-Headers': '*' } });
    if (req.method() === 'OPTIONS') return json({});
    if (req.method() === 'GET') return json(coupons);
    const id = new URL(req.url()).pathname.split('/').pop();
    if (req.method() === 'PATCH') {
      patches++;
      await new Promise(resolve => setTimeout(resolve, 120));
      coupons = coupons.map(item => item.id === id ? { ...item, ...req.postDataJSON() } : item);
      return json(coupons.find(item => item.id === id));
    }
    if (req.method() === 'DELETE') {
      deletions++;
      if (failDelete) return route.fulfill({ status: 500, json: { message: 'Test delete failure' }, headers: { 'Access-Control-Allow-Origin': 'http://localhost:3009' } });
      coupons = coupons.filter(item => item.id !== id);
      return json({ deleted: true });
    }
    throw Error('Unexpected coupon operation');
  });
  await page.goto('http://localhost:3009/super-admin/coupons');
  const row = code => page.getByRole('row').filter({ has: page.getByText(code, { exact: true }) });
  await row('USEDTEST').getByText('Active', { exact: true }).waitFor();
  await row('USEDTEST').getByRole('button', { name: 'Deactivate coupon USEDTEST', exact: true }).evaluate(button => { button.click(); button.click(); });
  await row('USEDTEST').getByText('Inactive', { exact: true }).waitFor();
  assert.equal(patches, 1, 'double click sends one status update');
  await page.reload();
  await row('USEDTEST').getByText('Inactive', { exact: true }).waitFor();
  await row('USEDTEST').getByRole('button', { name: 'Activate coupon USEDTEST', exact: true }).click();
  await row('USEDTEST').getByText('Active', { exact: true }).waitFor();
  page.once('dialog', dialog => dialog.dismiss());
  await row('USEDTEST').getByRole('button', { name: 'Delete coupon USEDTEST', exact: true }).click();
  assert.equal(deletions, 0, 'cancelled deletion sends no request');
  page.on('dialog', dialog => dialog.accept());
  failDelete = true;
  await row('USEDTEST').getByRole('button', { name: 'Delete coupon USEDTEST', exact: true }).click();
  await page.getByText('Test delete failure', { exact: true }).waitFor();
  assert.equal(await row('USEDTEST').count(), 1, 'failed deletion keeps the coupon visible');
  failDelete = false;
  await row('USEDTEST').getByRole('button', { name: 'Delete coupon USEDTEST', exact: true }).click();
  await row('USEDTEST').waitFor({ state: 'detached' });
  await page.reload();
  await row('UNUSEDTEST').waitFor();
  assert.equal(await row('USEDTEST').count(), 0, 'used coupon remains deleted after reload');
  await row('UNUSEDTEST').getByRole('button', { name: 'Delete coupon UNUSEDTEST', exact: true }).click();
  await page.getByText('No coupons yet. Create your first discount coupon.', { exact: true }).waitFor();
  console.log('PASS: coupon deactivate/reactivate, used/unused deletion, reload persistence, duplicate-click guard, cancellation and failed request UI. All mutations mocked.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await browser?.close(); await db?.end(); });
