// Ensure test environment is set before importing server
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

jest.mock('../../../services/pushService', () => ({ sendPushToUser: jest.fn().mockResolvedValue() }));

const request = require('supertest');
const app = require('../../../server');
const Message = require('../../../models/Message');
const Shift = require('../../../models/Shift');
const TimeOffRequest = require('../../../models/TimeOffRequest');
const User = require('../../../models/User');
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
const WEEK = '2030-03-04'; // a Monday
const NEXT_WEEK = '2030-03-11';

describe('POST /api/shifts/duplicate-week', () => {
  let admin, worker, colleague, home, service;

  const makeShift = (overrides = {}) =>
    createTestShift({
      home_id: home._id,
      service_id: service._id,
      date: WEEK,
      start_time: '08:00',
      end_time: '20:00',
      shift_type: 'day',
      required_staff_count: 2,
      ...overrides,
    });

  const duplicate = (user = admin, body = {}) =>
    request(app)
      .post('/api/shifts/duplicate-week')
      .set('Authorization', getAuthHeader(user._id))
      .send({ home_id: String(home._id), week_start: WEEK, ...body });

  const nextWeekShifts = () => Shift.find({ home_id: home._id, date: { $gte: NEXT_WEEK } }).sort({ date: 1 });

  beforeEach(async () => {
    await flushShiftChangeNotifications();
    home = await createTestHome({ name: 'Oak House' });
    service = await createTestService({ home_id: home._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
    admin = await createTestUser({ email: email('admin'), role: 'admin' });
    worker = await createTestUser({ email: email('worker'), role: 'support_worker', homes: [{ home_id: home._id }] });
    colleague = await createTestUser({ email: email('colleague'), role: 'support_worker', homes: [{ home_id: home._id }] });
  });

  test('copies allocated shifts and their staff seven days on, leaving unallocated shifts behind', async () => {
    await makeShift({ notes: 'Handover at 08:00', assigned_staff: [{ user_id: worker._id }, { user_id: colleague._id }] });
    await makeShift({ date: '2030-03-05', start_time: '09:00', end_time: '17:00' });

    const res = await duplicate().expect(200);

    expect(res.body).toMatchObject({ target_week_start: NEXT_WEEK, source_shifts: 1, shifts_created: 1, assignments_copied: 2, skipped: [] });
    const [copy, ...rest] = await nextWeekShifts();
    expect(rest).toHaveLength(0);
    expect(copy).toMatchObject({ date: NEXT_WEEK, start_time: '08:00', end_time: '20:00', shift_type: 'day', required_staff_count: 2, notes: 'Handover at 08:00' });
    expect(copy.assigned_staff.map((a) => String(a.user_id)).sort()).toEqual([String(worker._id), String(colleague._id)].sort());
  });

  test('does not carry over attendance or past approvals', async () => {
    await makeShift({
      assigned_staff: [{
        user_id: worker._id,
        attendance_status: 'clocked_out',
        clock_in_time: new Date('2030-03-04T08:00:00Z'),
        clock_out_time: new Date('2030-03-04T20:00:00Z'),
        rest_exception_status: 'confirmed',
        hours_cap_exception_status: 'confirmed',
      }],
    });

    await duplicate().expect(200);

    const [{ assigned_staff: [assignment] }] = await nextWeekShifts();
    expect(assignment.attendance_status).toBe('not_started');
    expect(assignment.clock_in_time).toBeNull();
    expect(assignment.rest_exception_status).toBe('none');
    expect(assignment.hours_cap_exception_status).toBe('none');
  });

  test('fills a matching shift already in next week instead of doubling it', async () => {
    await makeShift({ assigned_staff: [{ user_id: worker._id }] });
    await makeShift({ date: NEXT_WEEK });

    const res = await duplicate().expect(200);

    expect(res.body).toMatchObject({ shifts_created: 0, shifts_updated: 1, assignments_copied: 1 });
    const shifts = await nextWeekShifts();
    expect(shifts).toHaveLength(1);
    expect(String(shifts[0].assigned_staff[0].user_id)).toBe(String(worker._id));
  });

  test('running it twice changes nothing the second time', async () => {
    await makeShift({ assigned_staff: [{ user_id: worker._id }] });

    await duplicate().expect(200);
    const res = await duplicate().expect(200);

    expect(res.body).toMatchObject({ shifts_created: 0, shifts_updated: 0, assignments_copied: 0, skipped: [] });
    const shifts = await nextWeekShifts();
    expect(shifts).toHaveLength(1);
    expect(shifts[0].assigned_staff).toHaveLength(1);
  });

  test('leaves a double-booked person off the copy and reports them, keeping everyone else', async () => {
    await makeShift({ assigned_staff: [{ user_id: worker._id }, { user_id: colleague._id }] });
    await makeShift({ date: NEXT_WEEK, start_time: '10:00', end_time: '14:00', assigned_staff: [{ user_id: worker._id }] });

    const res = await duplicate().expect(200);

    expect(res.body.assignments_copied).toBe(1);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0]).toMatchObject({ date: NEXT_WEEK, staff_name: worker.name });
    expect(res.body.skipped[0].reason).toContain('overlapping');
    const copy = await Shift.findOne({ home_id: home._id, date: NEXT_WEEK, start_time: '08:00' });
    expect(copy.assigned_staff.map((a) => String(a.user_id))).toEqual([String(colleague._id)]);
  });

  test('does not override rules for an admin: weekly cap breaches are reported', async () => {
    const fulltime = await createTestUser({ email: email('fulltime'), role: 'support_worker', type: 'fulltime', homes: [{ home_id: home._id }] });
    const dates = ['2030-03-04', '2030-03-05', '2030-03-06', '2030-03-07', '2030-03-08'];
    for (const date of dates) {
      await makeShift({ date, assigned_staff: [{ user_id: fulltime._id }] });
    }

    const res = await duplicate().expect(200);

    expect(res.body.skipped.some((s) => s.staff_name === fulltime.name && /weekly hours/i.test(s.reason))).toBe(true);
    const copied = await Shift.countDocuments({ date: { $gte: NEXT_WEEK }, 'assigned_staff.user_id': fulltime._id });
    expect(copied).toBeLessThan(dates.length);
  });

  test('skips staff who are no longer active', async () => {
    await makeShift({ assigned_staff: [{ user_id: worker._id }] });
    await User.updateOne({ _id: worker._id }, { is_active: false });

    const res = await duplicate().expect(200);

    expect(res.body.assignments_copied).toBe(0);
    expect(res.body.skipped[0]).toMatchObject({ staff_name: worker.name });
  });

  test('skips shifts whose copy would already have started', async () => {
    await makeShift({ date: '2020-03-02', assigned_staff: [{ user_id: worker._id }] });

    const res = await duplicate(admin, { week_start: '2020-03-02' }).expect(200);

    expect(res.body).toMatchObject({ source_shifts: 1, shifts_created: 0, assignments_copied: 0 });
    expect(res.body.skipped[0].reason).toContain('already started');
    expect(await Shift.countDocuments({ date: '2020-03-09' })).toBe(0);
  });

  test('tells each copied staff member once, in one summary', async () => {
    await makeShift({ assigned_staff: [{ user_id: worker._id }] });
    await makeShift({ date: '2030-03-05', assigned_staff: [{ user_id: worker._id }] });

    await duplicate().expect(200);
    await flushShiftChangeNotifications();

    const messages = await Message.find({ to_user_id: worker._id });
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toContain('Assigned: Mon 11 Mar');
    expect(messages[0].body).toContain('Assigned: Tue 12 Mar');
  });

  test('rejects a week_start that is not a Monday', async () => {
    await duplicate(admin, { week_start: '2030-03-05' }).expect(400);
    await duplicate(admin, { week_start: { $gte: '' } }).expect(400);
  });

  test('is refused for support workers', async () => {
    await duplicate(worker).expect(403);
  });

  describe('choosing the target week', () => {
    test.each([['ahead', '2030-04-08'], ['behind', '2030-01-28'], ['one week behind', '2030-02-25']])(
      'copies to a week %s', async (_label, target) => {
        await makeShift({ date: '2030-03-06', assigned_staff: [{ user_id: worker._id }] });

        const res = await duplicate(admin, { target_week_start: target }).expect(200);

        expect(res.body).toMatchObject({ source_week_start: WEEK, target_week_start: target, shifts_created: 1, assignments_copied: 1, skipped: [] });
        const wednesday = new Date(`${target}T00:00:00Z`);
        wednesday.setUTCDate(wednesday.getUTCDate() + 2);
        expect(await Shift.countDocuments({ date: wednesday.toISOString().slice(0, 10), 'assigned_staff.user_id': worker._id })).toBe(1);
      }
    );

    test.each([['six weeks ahead', '2030-04-15'], ['six weeks behind', '2030-01-21'], ['itself', WEEK], ['a non-Monday', '2030-03-12'], ['a non-string', { $gte: '' }], ['null', null]])(
      'rejects %s', async (_label, target) => {
        await duplicate(admin, { target_week_start: target }).expect(400);
      }
    );

    test('copies from a past week, and flags shifts copied into one', async () => {
      const iso = (d) => d.toISOString().slice(0, 10);
      const thisMonday = new Date();
      thisMonday.setUTCDate(thisMonday.getUTCDate() - ((thisMonday.getUTCDay() + 6) % 7));
      const weeks = (n) => iso(new Date(thisMonday.getTime() + n * 7 * 86400000));
      await makeShift({ date: weeks(-2), assigned_staff: [{ user_id: worker._id }] });

      const ahead = await duplicate(admin, { week_start: weeks(-2), target_week_start: weeks(2) }).expect(200);
      expect(ahead.body).toMatchObject({ shifts_created: 1, skipped: [] });
      const back = await duplicate(admin, { week_start: weeks(2), target_week_start: weeks(-1) }).expect(200);
      expect(back.body.shifts_created).toBe(0);
      expect(back.body.skipped[0]).toMatchObject({ reason: 'This shift has already started', overridable: false });
    });
  });

  test('copies shifts with no staff only when asked, and staffed shifts get matching shifts first', async () => {
    await makeShift();
    await makeShift({ assigned_staff: [{ user_id: worker._id }] });
    await makeShift({ date: NEXT_WEEK });

    const res = await duplicate(admin, { include_unassigned: true }).expect(200);

    expect(res.body).toMatchObject({ source_shifts: 2, target_existing_shifts: 1, shifts_created: 1, shifts_updated: 1, assignments_copied: 1 });
    expect(await nextWeekShifts()).toHaveLength(2);
    const again = await duplicate(admin, { include_unassigned: true }).expect(200);
    expect(again.body).toMatchObject({ shifts_created: 0, shifts_updated: 0 });
  });

  describe('preview', () => {
    test('saves nothing, tells nobody and matches the real copy, cap reached by copied shifts included', async () => {
      const fulltime = await createTestUser({ email: email('fulltime'), role: 'support_worker', type: 'fulltime', homes: [{ home_id: home._id }] });
      for (const day of ['04', '05', '06', '07', '08']) {
        await makeShift({ date: `2030-03-${day}`, assigned_staff: [{ user_id: fulltime._id }] });
      }

      const preview = await duplicate(admin, { preview: true }).expect(200);
      await flushShiftChangeNotifications();
      expect(await nextWeekShifts()).toHaveLength(0);
      expect(await Message.countDocuments({ to_user_id: fulltime._id })).toBe(0);
      expect(preview.body.skipped).toEqual([expect.objectContaining({
        user_id: String(fulltime._id), overridable: true, conflict_types: ['fulltime_weekly_cap_exceeded'],
      })]);

      const real = await duplicate().expect(200);
      expect({ ...real.body, preview: true }).toEqual(preview.body);
    });

    test('finds overlaps and short rest between copied shifts', async () => {
      await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await makeShift({ start_time: '10:00', end_time: '14:00', assigned_staff: [{ user_id: worker._id }] });
      await makeShift({ start_time: '22:00', end_time: '23:30', assigned_staff: [{ user_id: worker._id }] });

      const preview = await duplicate(admin, { preview: true }).expect(200);

      expect(preview.body.skipped.map((s) => [s.conflict_types, s.overridable])).toEqual([
        [['overlapping_shift'], false],
        [['insufficient_rest'], true],
      ]);
      const real = await duplicate().expect(200);
      expect({ ...real.body, preview: true }).toEqual(preview.body);
    });
  });

  describe('overrides', () => {
    const onLeave = () => TimeOffRequest.create({
      user_id: worker._id, start_date: NEXT_WEEK, end_date: NEXT_WEEK, status: 'approved', request_type: 'annual_leave', reason: 'Holiday',
    });
    const overrideFor = (shift, conflict_types = ['time_off']) =>
      [{ source_shift_id: String(shift._id), user_id: String(worker._id), conflict_types }];

    test('an admin can copy someone despite the rules they approved', async () => {
      const source = await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await onLeave();

      const blocked = await duplicate(admin, { preview: true }).expect(200);
      expect(blocked.body.skipped[0]).toMatchObject({ conflict_types: ['time_off'], overridable: true, source_shift_id: String(source._id) });
      const res = await duplicate(admin, { overrides: overrideFor(source) }).expect(200);

      expect(res.body).toMatchObject({ assignments_copied: 1, assignments_overridden: 1, skipped: [] });
    });

    test('a rule that was not approved still blocks', async () => {
      const source = await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await onLeave();

      const res = await duplicate(admin, { overrides: overrideFor(source, ['insufficient_rest']) }).expect(200);

      expect(res.body).toMatchObject({ assignments_copied: 0, assignments_overridden: 0 });
      expect(res.body.skipped).toHaveLength(1);
    });

    test('double-booking is never overridden', async () => {
      const source = await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await makeShift({ date: NEXT_WEEK, start_time: '10:00', end_time: '14:00', assigned_staff: [{ user_id: worker._id }] });

      const res = await duplicate(admin, { overrides: overrideFor(source, ['overlapping_shift']) }).expect(200);

      expect(res.body.assignments_copied).toBe(0);
      expect(res.body.skipped[0].overridable).toBe(false);
    });

    test('records an approved weekly cap breach', async () => {
      const fulltime = await createTestUser({ email: email('fulltime'), role: 'support_worker', type: 'fulltime', homes: [{ home_id: home._id }] });
      for (const day of ['04', '05', '06', '07', '08']) {
        await makeShift({ date: `2030-03-${day}`, assigned_staff: [{ user_id: fulltime._id }] });
      }
      const { body: { skipped } } = await duplicate(admin, { preview: true }).expect(200);
      const overrides = skipped.map(({ source_shift_id, user_id, conflict_types }) => ({ source_shift_id, user_id, conflict_types }));

      const res = await duplicate(admin, { overrides }).expect(200);

      expect(res.body).toMatchObject({ assignments_copied: 5, skipped: [] });
      expect(await Shift.countDocuments({ date: { $gte: NEXT_WEEK }, 'assigned_staff.hours_cap_exception_status': 'confirmed' })).toBe(1);
    });

    test('non-admins cannot override', async () => {
      const senior = await createTestUser({ email: email('senior'), role: 'senior_staff', homes: [{ home_id: home._id }] });
      const source = await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await onLeave();

      const res = await duplicate(senior, { overrides: overrideFor(source) }).expect(200);

      expect(res.body.assignments_copied).toBe(0);
      expect(res.body.skipped[0].overridable).toBe(false);
    });

    test('malformed overrides are rejected', async () => {
      await duplicate(admin, { overrides: 'all' }).expect(400);
      await duplicate(admin, { overrides: [{ source_shift_id: {}, user_id: 'x', conflict_types: [] }] }).expect(400);
    });
  });

  describe('POST /api/shifts/copy-weeks', () => {
    const THIRD_WEEK = '2030-03-18';
    const copyWeeks = (body = {}, user = admin) =>
      request(app)
        .post('/api/shifts/copy-weeks')
        .set('Authorization', getAuthHeader(user._id))
        .send({ home_id: String(home._id), week_start: WEEK, target_week_starts: [NEXT_WEEK, THIRD_WEEK], ...body });

    test('copies to every listed week, ahead and behind, and re-running changes nothing', async () => {
      await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      const target_week_starts = [THIRD_WEEK, '2030-02-25', NEXT_WEEK];

      const res = await copyWeeks({ target_week_starts }).expect(200);

      expect(res.body.weeks.map((w) => [w.target_week_start, w.assignments_copied])).toEqual([
        ['2030-02-25', 1], [NEXT_WEEK, 1], [THIRD_WEEK, 1],
      ]);
      expect(await Shift.countDocuments({ 'assigned_staff.user_id': worker._id })).toBe(4);
      const again = await copyWeeks({ target_week_starts }).expect(200);
      expect(again.body.weeks.every((w) => w.shifts_created === 0 && w.assignments_copied === 0)).toBe(true);
    });

    test('preview finds clashes between target weeks, saves nothing and matches the copy', async () => {
      // Monday early + Sunday late: Sunday's copy ends 5h before the next copied Monday starts.
      await makeShift({ start_time: '03:00', end_time: '09:00', assigned_staff: [{ user_id: worker._id }] });
      await makeShift({ date: '2030-03-10', start_time: '16:00', end_time: '22:00', assigned_staff: [{ user_id: worker._id }] });

      const preview = await copyWeeks({ preview: true }).expect(200);
      expect(await nextWeekShifts()).toHaveLength(0);
      const real = await copyWeeks().expect(200);

      expect(preview.body.weeks[1].skipped).toEqual([expect.objectContaining({
        target_week_start: THIRD_WEEK, conflict_types: ['insufficient_rest'], overridable: true,
      })]);
      expect(real.body.weeks.map((w) => ({ ...w, preview: true }))).toEqual(preview.body.weeks);
    });

    test('an override applies only to the week it names', async () => {
      const source = await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      await TimeOffRequest.create({ user_id: worker._id, start_date: NEXT_WEEK, end_date: THIRD_WEEK, status: 'approved', request_type: 'annual_leave', reason: 'Holiday' });
      const override = { source_shift_id: String(source._id), user_id: String(worker._id), conflict_types: ['time_off'] };

      const res = await copyWeeks({ overrides: [{ ...override, target_week_start: THIRD_WEEK }] }).expect(200);

      expect(res.body.weeks.map((w) => w.assignments_overridden)).toEqual([0, 1]);
      expect(res.body.weeks[0].skipped).toHaveLength(1);
      await copyWeeks({ overrides: [override] }).expect(400);
    });

    test('rejects bad target lists and copies nothing if any week is out of range', async () => {
      await makeShift({ assigned_staff: [{ user_id: worker._id }] });
      for (const target_week_starts of [undefined, [], NEXT_WEEK, [NEXT_WEEK, NEXT_WEEK], [NEXT_WEEK, WEEK], [NEXT_WEEK, '2030-04-15'], [null]]) {
        await copyWeeks({ target_week_starts }).expect(400);
      }
      expect(await nextWeekShifts()).toHaveLength(0);
      await copyWeeks({}, worker).expect(403);
    });
  });
});
