process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const Availability = require('../../../models/Availability');
const TimeOffRequest = require('../../../models/TimeOffRequest');
const { createTestUser, getAuthHeader } = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;

describe('POST /api/availability/copy-week', () => {
  let admin, parttime, fulltime;

  beforeEach(async () => {
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    parttime = await createTestUser({ type: 'parttime', email: email('pt') });
    fulltime = await createTestUser({ type: 'fulltime', email: email('ft') });
  });

  const add = (date, extra = {}) => Availability.create({ user_id: parttime._id, date, status: 'available', ...extra });
  const onDate = (date) => Availability.findOne({ user_id: parttime._id, date });
  const copy = (as, body = {}) => request(app).post('/api/availability/copy-week')
    .set('Authorization', getAuthHeader(as._id))
    .send({ user_id: parttime._id.toString(), week_start: '2030-01-07', target_week_starts: ['2030-01-14', '2030-02-11'], ...body });

  it('copies each set day to every chosen week and no others', async () => {
    await add('2030-01-07', { status: 'partial', start_time: '10:00', end_time: '14:00', preferred_shift_type: 'day', notes: 'School run' });
    await add('2030-01-13', { status: 'unavailable' });
    const res = await copy(parttime);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ days_copied: 4, days_kept: 0, days_on_leave: 0 });
    expect(await onDate('2030-02-11')).toMatchObject({
      status: 'partial', start_time: '10:00', end_time: '14:00', preferred_shift_type: 'day', notes: 'School run'
    });
    expect(await onDate('2030-01-20')).toMatchObject({ status: 'unavailable', is_available: false });
    expect(await Availability.countDocuments({ user_id: parttime._id })).toBe(6);
  });

  it('keeps days already set unless asked to replace them', async () => {
    await add('2030-01-07', { status: 'unavailable' });
    await add('2030-01-14', { status: 'partial', start_time: '10:00', end_time: '14:00', notes: 'Old' });
    expect((await copy(parttime)).body).toMatchObject({ days_copied: 1, days_kept: 1 });
    expect((await onDate('2030-01-14')).status).toBe('partial');

    expect((await copy(parttime, { replace_existing: true })).body).toMatchObject({ days_copied: 2, days_kept: 0 });
    const replaced = await onDate('2030-01-14');
    expect(replaced.status).toBe('unavailable');
    expect(replaced.start_time).toBeUndefined();
    expect(replaced.notes).toBeUndefined();
  });

  it('neither copies from nor writes to days of approved leave, even for admins', async () => {
    await add('2030-01-07');
    await add('2030-01-08', { status: 'unavailable', notes: 'Approved leave: Annual leave' });
    for (const date of ['2030-01-08', '2030-01-14']) {
      await TimeOffRequest.create({ user_id: parttime._id, start_date: date, end_date: date, reason: 'Holiday', request_type: 'annual_leave', status: 'approved' });
    }
    const res = await copy(admin, { replace_existing: true });
    expect(res.body).toEqual({ days_copied: 1, days_kept: 0, days_on_leave: 1 });
    expect(await onDate('2030-01-14')).toBeNull();
    expect(await onDate('2030-01-15')).toBeNull();
  });

  it('follows the availability permissions', async () => {
    await add('2030-01-07');
    expect((await copy(fulltime)).status).toBe(403);
    expect((await copy(fulltime, { user_id: fulltime._id.toString() })).status).toBe(403);
    expect((await copy(admin)).status).toBe(200);
  });

  it.each([
    ['a source that is not a Monday', { week_start: '2030-01-08' }],
    ['no weeks', { target_week_starts: [] }],
    ['a week that is not a Monday', { target_week_starts: ['2030-01-15'] }],
    ['the same week', { target_week_starts: ['2030-01-07'] }],
    ['an earlier week', { target_week_starts: ['2029-12-31'] }],
    ['more than five weeks ahead', { target_week_starts: ['2030-02-18'] }],
    ['a repeated week', { target_week_starts: ['2030-01-14', '2030-01-14'] }],
    ['a malformed user', { user_id: { $ne: null } }]
  ])('refuses %s', async (_name, body) => {
    await add('2030-01-07');
    expect((await copy(admin, body)).status).toBe(400);
    expect(await Availability.countDocuments({ user_id: parttime._id })).toBe(1);
  });

  it('refuses a week with nothing to copy', async () => {
    expect((await copy(parttime)).status).toBe(400);
  });
});
