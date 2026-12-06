process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const User = require('../../../models/User');
const PayrollAdjustment = require('../../../models/PayrollAdjustment');
const { createTestUser, createTestHome, getAuthHeader } = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;
const START = '2026-11-01';
const END = '2026-11-30';

describe('payroll adjustments', () => {
  let admin, keyWorker, worker, homeA, homeB;

  beforeEach(async () => {
    homeA = await createTestHome({ name: 'Home A' });
    homeB = await createTestHome({ name: 'Home B' });
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    keyWorker = await createTestUser({ role: 'key_worker', email: email('kw'), homes: [{ home_id: homeA._id }] });
    worker = await createTestUser({ email: email('sw'), homes: [{ home_id: homeA._id, is_default: true }] });
    await User.updateOne({ _id: worker._id }, { hourly_rate: 10 });
  });

  const adjust = (body, as = admin) =>
    request(app).post('/api/payroll/adjustments').set('Authorization', getAuthHeader(as._id)).send(body);

  const report = (query = {}) =>
    request(app)
      .get('/api/payroll')
      .set('Authorization', getAuthHeader(admin._id))
      .query({ start_date: START, end_date: END, mode: 'final', sleep_night_pay: 50, ...query })
      .expect(200);

  const rowFor = (res, user) => res.body.records.find((r) => r.user_id === user._id.toString());

  test('adjustments add a row and are folded into final payroll', async () => {
    await adjust({
      user_id: worker._id.toString(),
      date: '2026-11-12',
      day_hours: 3,
      night_hours: 1,
      sleep_nights: 1,
      leave_days: 1,
      amount: 20,
      reason: 'Clock-in failed; sleep-in not on rota',
    }).expect(201);

    const row = rowFor(await report(), worker);
    expect(row.day_hours).toBe(3);
    expect(row.night_hours).toBe(1);
    expect(row.paid_hours).toBe(4);
    expect(row.sleep_night_shifts).toBe(1);
    expect(row.sleep_in_pay).toBe(50);
    expect(row.leave_pay).toBe(75); // 7.5h × £10
    expect(row.adjustment_amount).toBe(20);
    expect(row.gross_pay).toBe(4 * 10 + 50 + 75 + 20);
    expect(row.adjustments).toHaveLength(1);
    expect(row.adjustments[0].reason).toMatch(/Clock-in failed/);
    expect(row.adjustments[0].created_by_name).toBe(admin.name);
  });

  test('draft payroll ignores adjustments; out-of-range dates are excluded', async () => {
    await adjust({ user_id: worker._id.toString(), date: '2026-11-12', day_hours: 2, reason: 'x' }).expect(201);
    await adjust({ user_id: worker._id.toString(), date: '2026-12-01', day_hours: 5, reason: 'y' }).expect(201);

    expect(rowFor(await report({ mode: 'draft' }), worker)).toBeUndefined();
    expect(rowFor(await report(), worker).day_hours).toBe(2);
  });

  test('negative adjustments never take hours below zero, but a negative amount reduces gross', async () => {
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: -4, amount: -15, reason: 'Overpaid last month' }).expect(201);
    const row = rowFor(await report(), worker);
    expect(row.day_hours).toBe(0);
    expect(row.gross_pay).toBe(-15);
  });

  test('home scoping uses the adjustment home (default home when none given)', async () => {
    const res = await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: 1, reason: 'x' }).expect(201);
    expect(res.body.home_id).toBe(homeA._id.toString());

    expect(rowFor(await report({ home_id: homeA._id.toString() }), worker).day_hours).toBe(1);
    expect(rowFor(await report({ home_id: homeB._id.toString() }), worker)).toBeUndefined();
    expect(rowFor(await report(), worker).day_hours).toBe(1);
  });

  test('admins can list, edit and delete adjustments', async () => {
    const created = await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: 1, reason: 'x' }).expect(201);
    const id = created.body.id;

    const list = await request(app)
      .get('/api/payroll/adjustments')
      .set('Authorization', getAuthHeader(admin._id))
      .query({ start_date: START, end_date: END })
      .expect(200);
    expect(list.body.map((a) => a.id)).toEqual([id]);

    const updated = await request(app)
      .put(`/api/payroll/adjustments/${id}`)
      .set('Authorization', getAuthHeader(admin._id))
      .send({ day_hours: 2.5, reason: 'Corrected' })
      .expect(200);
    expect(updated.body.day_hours).toBe(2.5);
    expect(updated.body.reason).toBe('Corrected');
    expect(rowFor(await report(), worker).day_hours).toBe(2.5);

    await request(app).delete(`/api/payroll/adjustments/${id}`).set('Authorization', getAuthHeader(admin._id)).expect(200);
    expect(await PayrollAdjustment.countDocuments()).toBe(0);
  });

  test('validation: reason required, at least one change, bounds enforced', async () => {
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: 1 }).expect(400);
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', reason: 'nothing' }).expect(400);
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', amount: 999999, reason: 'typo' }).expect(400);
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', sleep_nights: 1.5, reason: 'x' }).expect(400);
    await adjust({ user_id: worker._id.toString(), date: 'nope', day_hours: 1, reason: 'x' }).expect(400);
    expect(await PayrollAdjustment.countDocuments()).toBe(0);
  });

  test('non-admins cannot make or see adjustments', async () => {
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: 1, reason: 'x' }, keyWorker).expect(403);
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', day_hours: 1, reason: 'x' }, worker).expect(403);
    await request(app)
      .get('/api/payroll/adjustments')
      .set('Authorization', getAuthHeader(keyWorker._id))
      .query({ start_date: START, end_date: END })
      .expect(403);
  });

  test('PDF export includes adjusted rows', async () => {
    await adjust({ user_id: worker._id.toString(), date: '2026-11-05', amount: 30, reason: 'Training bonus' }).expect(201);
    const res = await request(app)
      .get('/api/payroll/pdf')
      .set('Authorization', getAuthHeader(admin._id))
      .query({ start_date: START, end_date: END, mode: 'final' })
      .expect(200);
    expect(res.headers['content-type']).toMatch(/pdf/);
  });
});
