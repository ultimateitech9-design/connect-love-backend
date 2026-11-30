// Real SQL against isolated tables. No real accounts, logs or money are changed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
require('dotenv').config({ quiet: true });
const { User } = require('../dist/users/user.entity');
const { Agent } = require('../dist/agents/agent.entity');
const { MatchRelation, MatchStatus } = require('../dist/matches/match.entity');
const { Payment } = require('../dist/platform/payment.entity');
const { Contact } = require('../dist/support/contact.entity');
const { AuditLog } = require('../dist/platform/audit-log.entity');
const { PlatformRole } = require('../dist/platform/role.entity');
const { AdminDashboardService } = require('../dist/api/admin-dashboard.service');
const { AdminReadCache } = require('../dist/api/admin-read-cache');
const { AdminReadInvalidation } = require('../dist/api/admin-read-invalidation');
const { AdminLogsQueryDto } = require('../dist/api/admin-logs-query.dto');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
const prefix = `test_dash_${randomUUID().replaceAll('-', '').slice(0, 12)}_`;
const db = new DataSource({ type: 'mysql', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entityPrefix: prefix, entities: [User, Agent, MatchRelation, Payment, Contact, AuditLog, PlatformRole], synchronize: false });
async function run() {
  await db.initialize();
  for (const query of (await db.driver.createSchemaBuilder().log()).upQueries) {
    if (!query.query.startsWith(`CREATE TABLE \`${prefix}`) && !(query.query.startsWith(`ALTER TABLE \`${prefix}`) && query.query.includes(`REFERENCES \`${prefix}`))) throw Error('Unexpected schema operation');
    await db.query(query.query, query.parameters);
  }
  const users = db.getRepository(User), logs = db.getRepository(AuditLog), agents = db.getRepository(Agent);
  const old = new Date('2025-01-15T12:00:00Z'), next = new Date('2026-01-15T12:00:00Z');
  const agent = await agents.save({ name: 'Agent test', email: `${randomUUID()}@example.test`, password: 'unused', status: 'active', createdAt: old });
  await agents.save([{ name: 'Banned agent', email: `${randomUUID()}@example.test`, password: 'unused', status: 'banned', createdAt: next }, { name: 'Deleted agent', email: `${randomUUID()}@example.test`, password: 'unused', status: 'deleted' }]);
  const make = (name, fields = {}) => users.save({ name, email: `${randomUUID()}@example.test`, password: 'unused', createdAt: old, ...fields });
  const root = await make('Root', { role: 'super_admin' });
  const member = await make('Member', { createdAt: next, createdByAgentId: agent.id });
  await make('Premium', { plan: 'gold', planExpiresAt: new Date(Date.now() + 86400000), createdAt: new Date() });
  await make('Expired', { plan: 'platinum', planExpiresAt: new Date(Date.now() - 86400000), status: 'banned' });
  await db.getRepository(MatchRelation).save([{ senderId: root.id, receiverId: member.id, status: MatchStatus.MATCHED, createdAt: old }, { senderId: member.id, receiverId: root.id, status: MatchStatus.MATCHED, createdAt: next }, { senderId: root.id, receiverId: member.id, status: MatchStatus.PENDING, createdAt: next }]);
  await db.getRepository(Payment).save([{ planName: 'gold', amount: '10.50', status: 'successful' }, { planName: 'gold', amount: '20.25', status: 'successful' }, { planName: 'gold', amount: '99', status: 'failed' }]);
  await db.getRepository(Contact).save([{ name: 'A', email: 'a@example.test', subject: 'A', message: 'A', status: 'open' }, { name: 'B', email: 'b@example.test', subject: 'B', message: 'B', status: 'closed' }]);
  await db.getRepository(PlatformRole).save({ role: 'Super Admin', permissions: 32, status: 'Active' });
  await logs.save(Array.from({ length: 25 }, (_, i) => ({ userId: i < 2 ? root.id : member.id, user: 'Test', activity: `event-${i}`, action: 'Test', module: 'Test', role: 'user', loginAt: i < 10 ? new Date(Date.now() - 60000) : null, logoutAt: i >= 5 && i < 10 ? new Date() : null, durationSeconds: i < 10 ? 60 : null, createdAt: new Date(Date.now() - i * 1000) })));
  const cache = new AdminReadCache(), invalidation = new AdminReadInvalidation(db, cache);
  invalidation.onModuleInit();
  let queryCount = 0;
  const factory = db.createQueryRunner.bind(db);
  db.createQueryRunner = (...args) => { const runner = factory(...args); const query = runner.query.bind(runner); runner.query = (...input) => { if (/^SELECT/i.test(input[0])) queryCount++; return query(...input); }; return runner; };
  const reads = new AdminDashboardService(db, cache);
  const responses = await Promise.all(Array.from({ length: 10 }, () => reads.dashboard('super_admin', root.id)));
  assert.equal(queryCount, 7, 'ten concurrent dashboards execute only five rollups and two access queries');
  const data = responses[0], stat = label => data.stats.find(row => row.label === label).value;
  assert.equal(stat('Total Users'), '6'); assert.equal(stat('Active Users'), '4'); assert.equal(stat('Premium Users'), '1'); assert.equal(stat('Registered Agents'), '2'); assert.equal(stat('Agent-created Users'), '1'); assert.equal(stat('Matches Done'), '2'); assert.equal(stat('Total Revenue'), '₹30.75'); assert.equal(stat('Pending Reports'), '1');
  assert.equal(data.access.activeSessions, 2); assert.equal(data.access.permissions, 32);
  assert(data.growth.some(row => row.month === '2025-01')); assert(data.growth.some(row => row.month === '2026-01'));
  assert.deepEqual(data.growth.map(row => row.month), [...data.growth.map(row => row.month)].sort());
  assert.equal(data.growth.reduce((total, row) => total + row.matches, 0), 2, 'pending requests are not charted as matches');
  assert.equal(data.growth.reduce((total, row) => total + row.users, 0), 6);
  const normal = await reads.dashboard('admin', root.id); assert.equal(normal.stats.find(row => row.label === 'Total Users').value, '4', 'role-scoped cache excludes agent totals for admin');
  await assert.rejects(reads.dashboard('user', member.id), /Forbidden/);
  const recent = await reads.logs('super_admin', { view: 'recent', limit: 100 });
  assert.equal(recent.logs.length, 10); assert(!('device' in recent.logs[0])); assert(!('ipAddress' in recent.logs[0]));
  await assert.rejects(reads.logs('admin', {}), /Forbidden/);
  const first = await reads.logs('super_admin', { page: 1, limit: 10 });
  const second = await reads.logs('super_admin', { page: 2, limit: 10 });
  assert.equal(first.total, 25); assert.equal(first.hasMore, true); assert.equal(first.summary.totalSessions, 10); assert.equal(first.summary.activeSessions, 5); assert.equal(first.summary.completedSessions, 5); assert.equal(first.summary.totalUsageSeconds, 600);
  assert(!first.logs.some(row => second.logs.some(other => row.id === other.id)));
  assert.equal((await reads.logs('super_admin', { search: '%', limit: 10 })).total, 0);
  assert.equal((await reads.logs('super_admin', { status: 'Active', limit: 10 })).total, 5);
  await users.update(root.id, { isOnline: true });
  const before = queryCount; await reads.dashboard('super_admin', root.id); assert.equal(queryCount, before, 'presence updates do not flush metric cache');
  const revision = cache.revision;
  await assert.rejects(db.transaction(async manager => { await manager.getRepository(User).save({ name: 'Rollback', email: `${randomUUID()}@example.test`, password: 'unused' }); throw Error('rollback'); }), /rollback/);
  assert.equal(cache.revision, revision, 'rolled-back writes do not invalidate committed read cache');
  await make('Committed');
  assert.equal((await reads.dashboard('super_admin', root.id)).stats.find(row => row.label === 'Total Users').value, '7', 'committed writes invalidate stats');
  await logs.save({ userId: root.id, user: 'New', activity: 'New event', action: 'Test', module: 'Test', role: 'super_admin' });
  assert.equal((await reads.logs('super_admin', { view: 'recent', limit: 10 })).logs[0].activity, 'New event');
  assert.equal((await reads.logs('super_admin', { search: 'super admin' })).total, 1, 'role search preserves displayed role labels');
  assert((await validate(plainToInstance(AdminLogsQueryDto, { limit: 1000, page: 0, status: 'invalid' }))).length >= 3);
  invalidation.onModuleDestroy();
  console.log('PASS: SQL totals, actual monthly records, multi-year chart, role/user isolation, concurrent cache deduplication, 10-record minimal activity, full log pagination/filtering, commit/rollback invalidation and presence cache stability. No real data changed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (!db.isInitialized) return;
  for (const suffix of ['matches', 'payments', 'contacts', 'audit_logs', 'platform_roles', 'agents', 'users']) {
    const table = prefix + suffix; if (!/^test_dash_[a-f0-9]{12}_[a-z_]+$/.test(table)) throw Error('Unsafe cleanup');
    await db.query(`DROP TABLE IF EXISTS \`${table}\``);
  }
  await db.destroy();
});
