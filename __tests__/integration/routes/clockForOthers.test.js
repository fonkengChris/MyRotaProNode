// Starting / ending a shift for someone else, and the Clock-In Analysis today view.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';
process.env.RATE_LIMIT_MAX_REQUESTS = '100000';

const request = require('supertest');
const moment = require('moment-timezone');
const app = require('../../../server');
const Shift = require('../../../models/Shift');
const Message = require('../../../models/Message');
const KeyWorkerAccessSettings = require('../../../models/KeyWorkerAccessSettings');
const { APP_TIMEZONE } = require('../../../utils/shiftTime');
const {
  createTestUser,
  createTestHome,
  createTestService,
  createTestShift,
  getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;
const as = (user) => ({ Authorization: getAuthHeader(user._id) });

// A shift that started `startedHoursAgo` hours ago and lasts `lengthHours`, in local time.
const running = (startedHoursAgo, lengthHours) => {
  const start = moment.tz(APP_TIMEZONE).subtract(startedHoursAgo, 'hours').startOf('minute');
  const end = start.clone().add(lengthHours, 'hours');
  return { date: start.format('YYYY-MM-DD'), start_time: start.format('HH:mm'), end_time: end.format('HH:mm'), start, end };
};

describe('starting and ending shifts for staff', () => {
  let admin, keyWorker, senior, worker, homeA, homeB, service, serviceB;

  const setAccess = async (values) => {
    const settings = await KeyWorkerAccessSettings.getSettings();
    settings.set(values);
    await settings.save();
  };

  const shiftFor = async (user, home = homeA, window = running(1, 8)) =>
    createTestShift({
      home_id: home._id,
      service_id: home === homeA ? service._id : serviceB._id,
      date: window.date,
      start_time: window.start_time,
      end_time: window.end_time,
      assigned_staff: [{ user_id: user._id, status: 'assigned' }],
    });

  const clock = (actor, shift, action, body) =>
    request(app).post(`/api/shifts/${shift._id}/${action}`).set(as(actor)).send(body);

  beforeEach(async () => {
    homeA = await createTestHome({ name: 'Home A' });
    homeB = await createTestHome({ name: 'Home B' });
    service = await createTestService({ home_id: homeA._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
    serviceB = await createTestService({ home_id: homeB._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    keyWorker = await createTestUser({ role: 'key_worker', email: email('kw'), homes: [{ home_id: homeA._id }] });
    senior = await createTestUser({ role: 'senior_staff', email: email('senior'), homes: [{ home_id: homeA._id }] });
    worker = await createTestUser({ email: email('sw'), homes: [{ home_id: homeA._id }] });
  });

  test('the setting is off for key workers by default', async () => {
    const me = await request(app).get('/api/auth/me').set(as(keyWorker)).expect(200);
    expect(me.body.user.access.clock_for_others).toBe('hidden');
  });

  test('admin starts a shift at a chosen time with a reason; staff is told', async () => {
    const window = running(1, 8);
    const shift = await shiftFor(worker, homeA, window);
    const time = window.start.clone().add(5, 'minutes').toISOString();

    await clock(admin, shift, 'clock-in', { user_id: worker._id, time, reason: 'Phone died' }).expect(200);

    const a = (await Shift.findById(shift._id)).assigned_staff[0];
    expect(a.clock_in_time.toISOString()).toBe(time);
    expect(a.attendance_status).toBe('clocked_in');
    expect(String(a.clock_in_recorded_by)).toBe(String(admin._id));
    expect(a.clock_in_recorded_reason).toBe('Phone died');

    // The notification is fire-and-forget; give it a moment.
    await new Promise((r) => setTimeout(r, 200));
    const msg = await Message.findOne({ to_user_id: worker._id, from_user_id: admin._id });
    expect(msg && msg.body).toMatch(/started your .* Reason: Phone died/);
  });

  test('admin ends a shift; defaults to now when no time is given', async () => {
    const shift = await shiftFor(worker);
    await clock(admin, shift, 'clock-in', { user_id: worker._id, reason: 'Forgot' }).expect(200);
    await clock(admin, shift, 'clock-out', { user_id: worker._id, reason: 'Left early, unwell' }).expect(200);

    const a = (await Shift.findById(shift._id)).assigned_staff[0];
    expect(a.attendance_status).toBe('clocked_out');
    expect(String(a.clock_out_recorded_by)).toBe(String(admin._id));
    expect(a.clock_out_recorded_reason).toBe('Left early, unwell');
  });

  test('a shift that has ended can still be started with a time inside it', async () => {
    const window = running(10, 8); // ended 2h ago
    const shift = await shiftFor(worker, homeA, window);
    const time = window.start.toISOString();
    await clock(admin, shift, 'clock-in', { user_id: worker._id, time, reason: 'No signal' }).expect(200);
  });

  test('rejects a missing reason, a future time, and times outside the shift', async () => {
    const window = running(1, 8);
    const shift = await shiftFor(worker, homeA, window);
    await clock(admin, shift, 'clock-in', { user_id: worker._id }).expect(400);
    await clock(admin, shift, 'clock-in', {
      user_id: worker._id, reason: 'x', time: moment().add(1, 'hour').toISOString(),
    }).expect(400);
    await clock(admin, shift, 'clock-in', {
      user_id: worker._id, reason: 'x', time: window.start.clone().subtract(30, 'minutes').toISOString(),
    }).expect(400);

    const time = window.start.clone().add(10, 'minutes');
    await clock(admin, shift, 'clock-in', { user_id: worker._id, reason: 'x', time: time.toISOString() }).expect(200);
    await clock(admin, shift, 'clock-out', {
      user_id: worker._id, reason: 'x', time: time.clone().subtract(1, 'minute').toISOString(),
    }).expect(400);
  });

  test('senior staff and key workers without the setting cannot act for others', async () => {
    const shift = await shiftFor(worker);
    await clock(senior, shift, 'clock-in', { user_id: worker._id, reason: 'x' }).expect(403);
    await clock(keyWorker, shift, 'clock-in', { user_id: worker._id, reason: 'x' }).expect(403);
    await request(app).get('/api/shifts/attendance/logs').set(as(keyWorker)).expect(403);
  });

  test('key workers with the setting act within their home scope', async () => {
    await setAccess({ clock_for_others: 'visible', home_scope: 'own' });
    const otherWorker = await createTestUser({ email: email('other'), homes: [{ home_id: homeB._id }] });
    const inScope = await shiftFor(worker);
    const outOfScope = await shiftFor(otherWorker, homeB);

    await clock(keyWorker, inScope, 'clock-in', { user_id: worker._id, reason: 'Phone died' }).expect(200);
    await clock(keyWorker, outOfScope, 'clock-in', { user_id: otherWorker._id, reason: 'x' }).expect(403);

    const res = await request(app).get('/api/shifts/attendance/logs').query({ view: 'today' }).set(as(keyWorker)).expect(200);
    const ids = res.body.logs.map((l) => String(l.shift_id));
    expect(ids).toContain(String(inScope._id));
    expect(ids).not.toContain(String(outOfScope._id));

    await setAccess({ home_scope: 'all' });
    await clock(keyWorker, outOfScope, 'clock-in', { user_id: otherWorker._id, reason: 'x' }).expect(200);
  });

  test('today view: today plus last night still running; not ended or other days', async () => {
    const now = running(1, 8);
    const today = await shiftFor(worker, homeA, now);
    const stillRunning = await shiftFor(worker, homeA, running(20, 22)); // started yesterday-ish
    const old = await createTestShift({
      home_id: homeA._id, service_id: service._id,
      date: moment.tz(APP_TIMEZONE).subtract(3, 'days').format('YYYY-MM-DD'),
      start_time: '09:00', end_time: '17:00',
      assigned_staff: [{ user_id: worker._id, status: 'assigned' }],
    });

    const res = await request(app).get('/api/shifts/attendance/logs').query({ view: 'today' }).set(as(admin)).expect(200);
    const ids = res.body.logs.map((l) => String(l.shift_id));
    expect(ids).toContain(String(today._id));
    expect(ids).toContain(String(stillRunning._id));
    expect(ids).not.toContain(String(old._id));

    await clock(admin, today, 'clock-in', { user_id: worker._id, reason: 'Phone died' }).expect(200);
    const after = await request(app).get('/api/shifts/attendance/logs').query({ view: 'today' }).set(as(admin)).expect(200);
    const row = after.body.logs.find((l) => String(l.shift_id) === String(today._id));
    expect(row.clock_in_recorded_by).toBe(admin.name);
    expect(row.clock_in_recorded_reason).toBe('Phone died');
  });

  test('staff still clock themselves in as before', async () => {
    const shift = await shiftFor(worker);
    await clock(worker, shift, 'clock-in', {}).expect(200);
    const a = (await Shift.findById(shift._id)).assigned_staff[0];
    expect(a.clock_in_recorded_by).toBeNull();
  });
});
