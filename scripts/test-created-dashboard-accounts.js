// Isolated local tables and stubbed audit only. No real privileged accounts or emails.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const { JwtService } = require('@nestjs/jwt');
const { Reflector } = require('@nestjs/core');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');
require('dotenv').config({ quiet: true });
const { User } = require('../dist/users/user.entity');
const { Agent } = require('../dist/agents/agent.entity');
const { AdminService } = require('../dist/admin/admin.service');
const { AuthService } = require('../dist/auth/auth.service');
const { AgentsService } = require('../dist/agents/agents.service');
const { AgentGuard } = require('../dist/agents/agent.guard');
const { RolesGuard, Roles } = require('../dist/auth/roles.guard');
const { CreateManagementUserDto } = require('../dist/admin/dto/create-management-user.dto');
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local only');
const prefix = `test_roles_${randomUUID().replaceAll('-', '').slice(0, 12)}_`;
const db = new DataSource({ type: 'mysql', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entityPrefix: prefix, entities: [User, Agent], synchronize: false });
async function run() {
  await db.initialize();
  for (const query of (await db.driver.createSchemaBuilder().log()).upQueries) {
    if (!query.query.startsWith(`CREATE TABLE \`${prefix}`)) throw Error('Unexpected test schema operation');
    await db.query(query.query, query.parameters);
  }
  const users = db.getRepository(User), agents = db.getRepository(Agent);
  const service = new AdminService(users, {}, {}, {});
  const password = 'Temporary-test-only-123!';
  const input = role => ({ name: `Test ${role}`, email: `${randomUUID()}@example.test`, password, role });
  for (const role of ['agent', 'super_admin', 'admin', 'user']) {
    for (const actor of ['admin', 'sales', 'support', 'user', undefined]) await assert.rejects(service.createManagementUser(input(role), actor), /Super Admin|admin access/);
  }
  const rootInput = input('super_admin'), agentInput = input('agent');
  for (const body of [rootInput, agentInput]) assert.equal((await validate(plainToInstance(CreateManagementUserDto, body))).length, 0);
  assert((await validate(plainToInstance(CreateManagementUserDto, input('invalid')))).length);
  const root = await service.createManagementUser(rootInput, 'super_admin');
  const agent = await service.createManagementUser(agentInput, 'super_admin');
  assert.equal(root.user.role, 'super_admin'); assert.equal(root.loginPath, '/management/super-admin'); assert.equal(root.dashboardPath, '/super-admin');
  assert.equal(agent.user.role, 'agent'); assert.equal(agent.loginPath, '/coordinator/login'); assert.equal(agent.dashboardPath, '/coordinator/dashboard');
  assert(!('password' in root.user)); assert(!('password' in agent.user));
  assert.equal(await users.count(), 1); assert.equal(await agents.count(), 1, 'agent uses its own account table');
  const savedAgent = await agents.createQueryBuilder('a').addSelect('a.password').where('a.id=:id', { id: agent.user.id }).getOne();
  assert.notEqual(savedAgent.password, password); assert(await require('bcryptjs').compare(password, savedAgent.password));
  const jwt = new JwtService({ secret: process.env.JWT_SECRET.trim() });
  const audit = { create: value => value, save: async value => ({ ...value, id: value.id || randomUUID() }) };
  const auth = new AuthService(users, audit, {}, jwt, {}, {});
  const rootLogin = await auth.managementLogin({ email: rootInput.email, password, role: 'super-admin' });
  assert.equal(rootLogin.user.role, 'super_admin');
  const rootClaims = jwt.verify(rootLogin.access_token);
  const handler = () => {}; Roles('super_admin')(handler);
  const context = request => ({ getHandler: () => handler, getClass: () => class Dashboard {}, switchToHttp: () => ({ getRequest: () => request }) });
  assert(new RolesGuard(new Reflector()).canActivate(context({ user: rootClaims })), 'created Super Admin token can access its dashboard');
  assert(!new RolesGuard(new Reflector()).canActivate(context({ user: { role: 'agent' } })));
  await assert.rejects(auth.managementLogin({ email: rootInput.email, password, role: 'admin' }), /Invalid email or password/);
  const agentAuth = new AgentsService(agents, users, db, jwt, {}, {});
  const agentLogin = await agentAuth.login({ email: agentInput.email, password });
  const request = { headers: { authorization: `Bearer ${agentLogin.token}` } };
  assert(await new AgentGuard(jwt, agents).canActivate(context(request)), 'created agent token passes dashboard authentication');
  assert.equal(request.agent.id, agent.user.id);
  await assert.rejects(new AgentGuard(jwt, agents).canActivate(context({ headers: { authorization: `Bearer ${rootLogin.access_token}` } })), /sign in/);
  await assert.rejects(auth.managementLogin({ email: agentInput.email, password, role: 'super-admin' }), /Invalid email or password/);
  await assert.rejects(service.createManagementUser({ ...agentInput, role: 'super_admin' }, 'super_admin'), /already exists/);
  await assert.rejects(service.createManagementUser({ ...rootInput, role: 'agent' }, 'super_admin'), /already exists/);
  await service.createManagementUser(input('sales'), 'admin');
  await service.createManagementUser(input('support'), 'admin');
  const regular = await service.createManagementUser(input('user'), 'super_admin');
  assert.equal(regular.user.plan, 'free'); assert.equal(regular.user.onboardingCompleted, false);
  console.log('PASS: Super Admin creates Agent/Super Admin IDs, correct stores and hashed credentials, login tokens pass intended dashboard guards, role isolation, lower-role creation blocked, duplicates rejected, existing account roles preserved. No real privileged accounts created.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (!db.isInitialized) return;
  for (const suffix of ['agents', 'users']) {
    const table = prefix + suffix;
    if (!/^test_roles_[a-f0-9]{12}_[a-z_]+$/.test(table)) throw Error('Unsafe cleanup');
    await db.query(`DROP TABLE IF EXISTS \`${table}\``);
  }
  await db.destroy();
});
