process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const Shift = require('../../../models/Shift');
const ServiceUser = require('../../../models/ServiceUser');
const TimeOffRequest = require('../../../models/TimeOffRequest');
const KeyWorkerPattern = require('../../../models/KeyWorkerPattern');
const SchedulingConflictService = require('../../../services/schedulingConflictService');
const { flushShiftChangeNotifications } = require('../../../services/shiftChangeNotifications');
const {
  createTestUser,
  createTestHome,
  createTestService,
  createTestShift,
  getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;
const WEEK = '2026-01-12'; // Monday
const NEXT_WEEK = '2026-01-19';
const TUE = '2026-01-13';

describe('Key worker rota', () => {
  let admin, keyWorker, worker, outsider, home, otherHome, service, serviceUser;

  beforeEach(async () => {
    await flushShiftChangeNotifications();
    home = await createTestHome({ name: 'Oak House' });
    otherHome = await createTestHome({ name: 'Elm House' });
    service = await createTestService({
      home_ids: [home._id, otherHome._id], category: 'personal_care', duration_hours: 8, max_staff_count: 5,
    });
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    keyWorker = await createTestUser({ role: 'key_worker', name: 'Kim Key', email: email('kw') });
    worker = await createTestUser({ email: email('sw'), homes: [{ home_id: home._id }] });
    outsider = await createTestUser({ email: email('out'), homes: [{ home_id: otherHome._id }] });
    serviceUser = await ServiceUser.create({ name: 'Alex', home_id: home._id, key_worker_ids: [keyWorker._id] });
  });

  const as = (user) => ({ Authorization: getAuthHeader(user._id) });

  const savePattern = (entries, user = admin, extra = {}) =>
    request(app)
      .put(`/api/key-worker-rota/patterns/${keyWorker._id}`)
      .set(as(user))
      .send({ entries, ...extra });

  const tuesdayVisit = (overrides = {}) => ({
    weekday: 2,
    home_id: home._id.toString(),
    start_time: '10:00',
    end_time: '16:00',
    shift_type: 'day',
    service_user_ids: [serviceUser._id.toString()],
    ...overrides,
  });

  const apply = (week = WEEK, user = admin) =>
    request(app).post('/api/key-worker-rota/week/apply-patterns').set(as(user)).send({ week_start: week });

  const kwShifts = () => Shift.find({ rota: 'key_worker' }).sort({ date: 1 });

  test('apply patterns creates draft visits once, then publish makes them live', async () => {
    await savePattern([tuesdayVisit(), tuesdayVisit({ weekday: 4, home_id: otherHome._id.toString(), service_user_ids: [] })]).expect(200);

    const first = await apply().expect(200);
    expect(first.body.shifts_created).toBe(2);
    const again = await apply().expect(200);
    expect(again.body.shifts_created).toBe(0);

    const shifts = await kwShifts();
    expect(shifts).toHaveLength(2);
    expect(shifts[0].date).toBe(TUE);
    expect(String(shifts[0].service_id)).toBe(String(service._id));
    expect(shifts[0].service_user_ids.map(String)).toEqual([String(serviceUser._id)]);
    expect(shifts.every((s) => s.assigned_staff[0].is_draft)).toBe(true);

    // Key workers don't see drafts; admins do.
    const kwView = await request(app).get('/api/key-worker-rota/week').query({ start: WEEK }).set(as(keyWorker)).expect(200);
    expect(kwView.body.shifts.every((s) => s.assigned_staff.length === 0)).toBe(true);
    const adminView = await request(app).get('/api/key-worker-rota/week').query({ start: WEEK }).set(as(admin)).expect(200);
    expect(adminView.body.has_drafts).toBe(true);

    const pub = await request(app).post('/api/key-worker-rota/week/publish').set(as(admin)).send({ week_start: WEEK }).expect(200);
    expect(pub.body.assignments_published).toBe(2);
    expect((await kwShifts()).every((s) => !s.assigned_staff[0].is_draft)).toBe(true);
  });

  test('apply patterns skips approved leave and clashes, and reports them', async () => {
    await savePattern([tuesdayVisit(), tuesdayVisit({ weekday: 3 })]).expect(200);
    await TimeOffRequest.create({
      user_id: keyWorker._id, start_date: TUE, end_date: TUE, reason: 'Holiday', request_type: 'annual_leave', status: 'approved',
    });
    await createTestShift({
      home_id: home._id, service_id: service._id, date: '2026-01-14', start_time: '09:00', end_time: '12:00',
      assigned_staff: [{ user_id: keyWorker._id }],
    });

    const res = await apply().expect(200);
    expect(res.body.shifts_created).toBe(0);
    expect(res.body.skipped).toHaveLength(2);
    expect(res.body.skipped[0].reason).toMatch(/leave/);
  });

  test('only admins manage the key worker rota', async () => {
    await savePattern([tuesdayVisit()], keyWorker).expect(403);
    await apply(WEEK, keyWorker).expect(403);

    const body = {
      rota: 'key_worker', home_id: home._id.toString(), service_id: service._id.toString(),
      date: TUE, start_time: '10:00', end_time: '14:00', shift_type: 'day',
    };
    await request(app).post('/api/shifts').set(as(keyWorker)).send(body).expect(403);
    const created = await request(app).post('/api/shifts').set(as(admin)).send(body).expect(201);
    expect(created.body.rota).toBe('key_worker');
    expect(created.body.required_staff_count).toBe(1);

    // Only key workers can be placed on it.
    await request(app).post(`/api/shifts/${created.body._id}/assign`).set(as(admin)).send({ user_id: worker._id.toString() }).expect(400);
    await request(app).post(`/api/shifts/${created.body._id}/assign`).set(as(admin)).send({ user_id: keyWorker._id.toString() }).expect(200);
    await request(app).delete(`/api/shifts/${created.body._id}`).set(as(keyWorker)).expect(403);
  });

  test('key worker shifts stay out of the staff rota but count for the key worker', async () => {
    const visit = await createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id, date: TUE,
      start_time: '10:00', end_time: '16:00', assigned_staff: [{ user_id: keyWorker._id }],
    });
    await createTestShift({ home_id: home._id, service_id: service._id, date: TUE, required_staff_count: 2 });

    // Staff rota reads and home conflicts ignore it.
    const staffRota = await request(app).get('/api/shifts').query({ home_id: home._id.toString(), kind: 'background' }).set(as(admin)).expect(200);
    expect(staffRota.body.some((s) => s._id === String(visit._id))).toBe(false);
    const conflicts = await SchedulingConflictService.getHomeConflicts(home._id, TUE, TUE);
    expect(JSON.stringify(conflicts)).not.toContain(String(visit._id));

    // Copy week leaves it behind.
    const copied = await request(app).post('/api/shifts/duplicate-week').set(as(admin)).send({ home_id: home._id.toString(), week_start: WEEK, include_unassigned: true });
    expect(copied.status).toBe(200);
    expect(copied.body.source_shifts).toBe(1); // only the staff shift is a copy source
    expect(await Shift.countDocuments({ rota: 'key_worker', date: { $gte: NEXT_WEEK } })).toBe(0);

    // Not offered for self-selection or swaps.
    const available = await request(app).get('/api/shifts/available')
      .query({ user_id: worker._id.toString(), start_date: TUE, end_date: TUE }).set(as(worker)).expect(200);
    expect(available.body.some((s) => s._id === String(visit._id))).toBe(false);

    // The key worker's own reads include it, and it blocks an overlapping staff shift.
    const mine = await request(app).get('/api/shifts').query({ user_id: keyWorker._id.toString() }).set(as(keyWorker)).expect(200);
    expect(mine.body.some((s) => s._id === String(visit._id))).toBe(true);
    const clash = await SchedulingConflictService.checkShiftAssignmentConflict(keyWorker._id, TUE, '12:00', '18:00', { shiftType: 'day' });
    expect(clash.conflictType).toBe('overlapping_shift');
  });

  test('staff see who is visiting their own homes only', async () => {
    await createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id, date: TUE,
      start_time: '10:00', end_time: '16:00', assigned_staff: [{ user_id: keyWorker._id }],
    });
    await createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id, date: '2026-01-14',
      start_time: '10:00', end_time: '16:00', assigned_staff: [{ user_id: keyWorker._id, is_draft: true }],
    });

    const mine = await request(app).get('/api/key-worker-rota/visits').query({ start: WEEK }).set(as(worker)).expect(200);
    expect(mine.body).toHaveLength(1); // the draft is hidden
    expect(mine.body[0]).toMatchObject({ key_worker_name: 'Kim Key', home_name: 'Oak House', date: TUE });
    expect(mine.body[0].service_user_ids).toBeUndefined();

    const other = await request(app).get('/api/key-worker-rota/visits').query({ start: WEEK }).set(as(outsider)).expect(200);
    expect(other.body).toHaveLength(0);
  });

  test('model rules: one key worker, no 1-to-1, service users only on key worker shifts', async () => {
    await expect(createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id, shift_type: 'one_to_one', service_user_id: serviceUser._id,
    })).rejects.toThrow(/cannot be a 1-to-1/);
    await expect(createTestShift({
      home_id: home._id, service_id: service._id, service_user_ids: [serviceUser._id],
    })).rejects.toThrow(/Only key worker shifts/);
    await expect(createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id,
      assigned_staff: [{ user_id: keyWorker._id }, { user_id: admin._id }],
    })).rejects.toThrow(/exactly one/);
    expect(await KeyWorkerPattern.countDocuments()).toBe(0);
  });

  test('the rest rule does not apply to key worker visits, on either side', async () => {
    const restTypes = (check) => (check.overridableConflicts || []).map((c) => c.conflictType);
    // Staff shift ends 09:00; a 12:00 start is only 3h later.
    await createTestShift({
      home_id: home._id, service_id: service._id, date: TUE, start_time: '06:00', end_time: '09:00',
      assigned_staff: [{ user_id: keyWorker._id }],
    });
    const asStaffShift = await SchedulingConflictService.checkShiftAssignmentConflict(keyWorker._id, TUE, '12:00', '16:00', { shiftType: 'day' });
    expect(restTypes(asStaffShift)).toContain('insufficient_rest');
    const asVisit = await SchedulingConflictService.checkShiftAssignmentConflict(keyWorker._id, TUE, '12:00', '16:00', { shiftType: 'day', rota: 'key_worker' });
    expect(restTypes(asVisit)).not.toContain('insufficient_rest');

    // An existing visit doesn't cause a rest breach for a staff shift either.
    await createTestShift({
      rota: 'key_worker', home_id: home._id, service_id: service._id, date: '2026-01-15', start_time: '06:00', end_time: '09:00',
      assigned_staff: [{ user_id: keyWorker._id }],
    });
    const afterVisit = await SchedulingConflictService.checkShiftAssignmentConflict(keyWorker._id, '2026-01-15', '12:00', '16:00', { shiftType: 'day' });
    expect(restTypes(afterVisit)).not.toContain('insufficient_rest');
  });

  test('key workers can work in every home', async () => {
    // Listed in any home's rota staff picker, though no home is on their profile.
    const listed = await request(app).get('/api/users')
      .query({ home_id: otherHome._id.toString(), include_key_workers: 'true' }).set(as(admin)).expect(200);
    expect(listed.body.some((u) => (u.id || u._id) === String(keyWorker._id))).toBe(true);
    const plain = await request(app).get('/api/users').query({ home_id: otherHome._id.toString() }).set(as(admin)).expect(200);
    expect(plain.body.some((u) => (u.id || u._id) === String(keyWorker._id))).toBe(false);

    // And can be put on a staff shift there.
    const shift = await createTestShift({ home_id: otherHome._id, service_id: service._id, date: TUE });
    await request(app).post(`/api/shifts/${shift._id}/assign`).set(as(admin)).send({ user_id: keyWorker._id.toString() }).expect(200);
  });
});
