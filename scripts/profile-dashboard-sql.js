// Read-only replay of the original query shape versus the optimized service.
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
require('dotenv').config({ quiet: true });
const db = require('../dist/data-source').default;
const { User } = require('../dist/users/user.entity');
const { Agent } = require('../dist/agents/agent.entity');
const { MatchRelation } = require('../dist/matches/match.entity');
const { Contact } = require('../dist/support/contact.entity');
const { Payment } = require('../dist/platform/payment.entity');
const { AdminDashboardService } = require('../dist/api/admin-dashboard.service');
const { AdminReadCache } = require('../dist/api/admin-read-cache');
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
async function run() {
  await db.initialize();
  const users = db.getRepository(User), agents = db.getRepository(Agent), matches = db.getRepository(MatchRelation), contacts = db.getRepository(Contact), payments = db.getRepository(Payment);
  const [root] = await db.query("SELECT id FROM users WHERE role='super_admin' AND status='active' LIMIT 1");
  let queries = [], tracing = false;
  const factory = db.createQueryRunner.bind(db);
  db.createQueryRunner = (...args) => { const runner = factory(...args), query = runner.query.bind(runner); runner.query = async (...input) => {
    const start = performance.now(), value = await query(...input);
    if (tracing && /^SELECT/i.test(input[0])) queries.push({ sql: input[0].replace(/\s+/g, ' '), ms: +(performance.now() - start).toFixed(2), returnedRows: Array.isArray(value) ? value.length : value.records?.length || 0 });
    return value;
  }; return runner; };
  async function profile(load) { queries = []; tracing = true; const start = performance.now(); await load(); tracing = false; return { ms: +(performance.now() - start).toFixed(2), queries: queries.length, returnedRows: queries.reduce((sum, row) => sum + row.returnedRows, 0), statements: queries }; }
  const originalReplay = await profile(async () => {
    await agents.createQueryBuilder('a').select(['a.id', 'a.createdAt', 'a.status']).where("a.status <> 'deleted'").getMany();
    await Promise.all([
      users.count(), users.count({ where: { status: 'active' } }), users.createQueryBuilder('u').where("u.plan IN ('gold','platinum') AND (u.planExpiresAt IS NULL OR u.planExpiresAt > :now)", { now: new Date() }).getCount(),
      matches.count({ where: { status: 'MATCHED' } }), contacts.count({ where: { status: 'open' } }), payments.createQueryBuilder('p').select('COALESCE(SUM(p.amount),0)', 'total').where("p.status='successful'").getRawOne(),
      users.find({ select: ['createdAt', 'plan', 'planExpiresAt', 'status'] }), matches.find({ select: ['createdAt'] }), payments.find({ where: { status: 'successful' }, select: ['amount', 'createdAt'] }), contacts.find({ select: ['createdAt', 'status'] }),
    ]);
    await users.createQueryBuilder('u').where('u.createdByAgentId IS NOT NULL').getCount();
  });
  const reads = new AdminDashboardService(db, new AdminReadCache());
  const optimizedCold = await profile(() => reads.dashboard('super_admin', root.id));
  const optimizedWarm = await profile(() => reads.dashboard('super_admin', root.id));
  const result = { environment: 'local; original query shape replay uses the same current indexed database, not a production timing', measuredAt: new Date().toISOString(), originalReplay, optimizedCold, optimizedWarm };
  fs.writeFileSync(path.resolve(__dirname, '../../docs/super-admin-sql-profile.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ originalReplay: { ms: originalReplay.ms, queries: originalReplay.queries, returnedRows: originalReplay.returnedRows }, optimizedCold: { ms: optimizedCold.ms, queries: optimizedCold.queries, returnedRows: optimizedCold.returnedRows }, optimizedWarm: { ms: optimizedWarm.ms, queries: optimizedWarm.queries, returnedRows: optimizedWarm.returnedRows } }));
}
run().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => { if (db.isInitialized) await db.destroy(); });
