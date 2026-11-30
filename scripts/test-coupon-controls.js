// Isolated local tables only. No real coupons, payments or accounts are changed.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
require('dotenv').config({ quiet: true });
const { Coupon } = require('../dist/payments/coupon.entity');
const { CouponsController } = require('../dist/payments/coupons.controller');
const { PaymentsService } = require('../dist/payments/payments.service');
const { User } = require('../dist/users/user.entity');
const { Payment } = require('../dist/platform/payment.entity');
const { CoinTransaction } = require('../dist/users/coin-transaction.entity');
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST)) throw Error('Local database only');
const prefix = `test_coupon_${randomUUID().replaceAll('-', '').slice(0, 12)}_`;
const db = new DataSource({ type: 'mysql', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entityPrefix: prefix, entities: [Coupon, User, Payment, CoinTransaction], synchronize: false });
async function run() {
  await db.initialize();
  for (const query of (await db.driver.createSchemaBuilder().log()).upQueries) {
    const create = query.query.startsWith(`CREATE TABLE \`${prefix}`);
    const foreignKey = query.query.startsWith(`ALTER TABLE \`${prefix}payments\``) && query.query.includes(`REFERENCES \`${prefix}users\``);
    if (!create && !foreignKey) throw Error('Unexpected schema operation');
    await db.query(query.query, query.parameters);
  }
  const repo = db.getRepository(Coupon), controller = new CouponsController(repo);
  const paymentService = new PaymentsService(db.getRepository(Payment), db.getRepository(User), repo, {}, {});
  const coupon = await controller.create({ code: 'CONTROL30', discountPercent: 30, applicablePlan: 'all' });
  assert.equal((await paymentService.discountFor(coupon.code, 'gold', 10000)).discountPaise, 3000);
  const inactive = await controller.update(coupon.id, { active: false });
  assert.equal(inactive.active, false);
  assert.equal((await repo.findOneBy({ id: coupon.id })).active, false);
  await assert.rejects(paymentService.discountFor(coupon.code, 'gold', 10000), /inactive/);
  await controller.update(coupon.id, { active: true });
  await assert.rejects(controller.update(coupon.id, { active: 'false' }), /true or false/);
  let deactivation;
  await db.transaction(async manager => {
    const locked = await manager.getRepository(Coupon).findOne({ where: { id: coupon.id }, lock: { mode: 'pessimistic_write' } });
    deactivation = controller.update(coupon.id, { active: false });
    await new Promise(resolve => setTimeout(resolve, 30));
    locked.usedCount = 2;
    await manager.getRepository(Coupon).save(locked);
  });
  await deactivation;
  assert.equal((await repo.findOneBy({ id: coupon.id })).usedCount, 2, 'status change cannot roll back a concurrent redemption');
  assert.equal((await repo.findOneBy({ id: coupon.id })).active, false);
  const payment = await db.getRepository(Payment).save({ userId: null, planName: 'gold', amount: '70.00', originalAmount: '100.00', discountAmount: '30.00', couponCode: coupon.code, status: 'successful', currency: 'INR' });
  const walletHistory = await db.getRepository(CoinTransaction).save({ userId: randomUUID(), type: 'recharge', grossCoins: 100, amountPaise: 7000, couponCode: coupon.code, discountPaise: 3000, status: 'completed' });
  assert.deepEqual(await controller.remove(coupon.id), { deleted: true });
  assert.equal(await repo.findOneBy({ id: coupon.id }), null, 'used coupons really delete');
  assert.equal((await controller.list()).length, 0);
  assert.equal((await db.getRepository(Payment).findOneBy({ id: payment.id })).couponCode, coupon.code);
  assert.equal((await db.getRepository(CoinTransaction).findOneBy({ id: walletHistory.id })).discountPaise, 3000);
  await assert.rejects(paymentService.discountFor(coupon.code, 'gold', 10000), /inactive/);
  assert.deepEqual(await controller.remove(coupon.id), { deleted: true }, 'repeat deletion is safe');
  const unused = await controller.create({ code: 'UNUSED', discountPercent: 10 });
  await controller.remove(unused.id);
  assert.equal(await repo.count(), 0);
  console.log('PASS: deactivate/reactivate persist, inactive/deleted coupons cannot apply, concurrent usage is preserved, used/unused coupons delete, payment and wallet history remain. No real data changed.');
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (!db.isInitialized) return;
  for (const suffix of ['payments', 'coin_transactions', 'coupons', 'users']) {
    const table = prefix + suffix;
    if (!/^test_coupon_[a-f0-9]{12}_[a-z_]+$/.test(table)) throw Error('Unsafe cleanup');
    await db.query(`DROP TABLE IF EXISTS \`${table}\``);
  }
  await db.destroy();
});
