// Read-only admin session; complaints and profile data are mocked. No real photos or accounts changed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const sharp = require('sharp');
require('dotenv').config({ quiet: true });
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
let db, browser;
async function run() {
  if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
  db = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
  const [admins] = await db.query("SELECT id FROM users WHERE role='super_admin' AND status='active' LIMIT 1");
  const token = new JwtService().sign({ sub: admins[0].id }, { secret: process.env.JWT_SECRET.trim(), expiresIn: '10m' });
  const portrait = await sharp({ create: { width: 900, height: 1600, channels: 3, background: 'pink' } }).png().toBuffer();
  const landscape = await sharp({ create: { width: 1600, height: 900, channels: 3, background: 'blue' } }).png().toBuffer();
  const source = buffer => `data:image/png;base64,${buffer.toString('base64')}`;
  const member = { id: randomUUID(), name: 'Photo Test', email: 'photo@example.test', gender: 'female', role: 'user', status: 'active', plan: 'free', account: 'free', avatarUrl: source(portrait), photos: [source(portrait), source(landscape), '/photo-preview-test.png'], joined: new Date().toISOString(), lastActive: new Date().toISOString(), createdAt: new Date().toISOString(), isVerified: false };
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE } : {}) });
  const context = await browser.newContext();
  await context.addCookies(['management_token', 'management_client_token', 'management_role'].map(name => ({ name, value: name === 'management_role' ? 'super_admin' : token, domain: 'localhost', path: '/' })));
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(120000);
  const errors = [], mutations = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/photo-preview-test.png', route => route.fulfill({ body: landscape, contentType: 'image/png' }));
  await page.route('**/support/tickets?**', route => route.fulfill({ json: [{ id: 901, name: 'Photo Test', email: member.email, photoDataUrl: source(portrait), subject: 'Attachment test', message: 'Check the full attachment', status: 'open', createdAt: member.createdAt }], headers: { 'Access-Control-Allow-Origin': 'http://localhost:3009', 'Access-Control-Allow-Headers': '*' } }));
  await page.route('**/api/users**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'OPTIONS') return route.fulfill({ json: {}, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' } });
    if (request.method() !== 'GET') { mutations.push(request.method()); return route.fulfill({ status: 500, json: { message: 'Unexpected profile mutation' } }); }
    if (url.pathname.endsWith('/avatar')) return route.fulfill({ body: portrait, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' } });
    const value = url.pathname === '/api/users' ? { users: [member], total: 1, page: 1, limit: 100, hasMore: false } : { user: member };
    return route.fulfill({ json: value, headers: { 'Access-Control-Allow-Origin': 'http://localhost:3009', 'Access-Control-Allow-Headers': '*' } });
  });
  async function openPhoto(label, width, height, blob = true) {
    const link = page.getByRole('link', { name: label, exact: true });
    await page.waitForFunction(label => !![...document.querySelectorAll('a')].find(link => link.getAttribute('aria-label') === label)?.getAttribute('href'), label);
    const opening = context.waitForEvent('page');
    await link.click();
    const photo = await opening;
    await photo.waitForLoadState();
    assert.equal(photo.url().startsWith('blob:'), blob, 'data uploads open through a browser-safe Blob URL');
    await photo.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
    assert.deepEqual(await photo.locator('img').evaluate(image => [image.naturalWidth, image.naturalHeight]), [width, height], 'original photo dimensions are retained');
    assert(await photo.evaluate(() => window.opener === null), 'new photo tab has no opener access');
    await photo.close();
  }
  await page.goto('http://localhost:3009/super-admin/complaints', { waitUntil: 'domcontentloaded' });
  await openPhoto('Open complaint 901 photo in full size', 900, 1600);
  await page.goto('http://localhost:3009/super-admin/user-360', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Photo Test/ }).first().click();
  await openPhoto('Open Photo Test photo 1 in full size', 900, 1600);
  await openPhoto('Open Photo Test photo 2 in full size', 1600, 900);
  await openPhoto('Open Photo Test photo 3 in full size', 1600, 900, false);
  await openPhoto('Open Photo Test profile photo in full size', 900, 1600);
  let confirmation = 0;
  page.once('dialog', dialog => { confirmation++; return dialog.dismiss(); });
  await page.getByRole('button', { name: 'Remove photo 1', exact: true }).click();
  assert.equal(confirmation, 1, 'remove remains a separate control');
  assert.deepEqual(mutations, [], 'viewing photos never edits or deletes them');
  assert.deepEqual(errors, []);
  console.log('PASS: complaint attachment, User 360 header and all gallery photos open full images in new tabs; portrait/landscape dimensions, URL photos, opener isolation and separate remove control. No real data changed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await browser?.close(); await db?.end(); });
