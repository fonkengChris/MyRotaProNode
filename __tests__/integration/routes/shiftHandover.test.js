process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

jest.mock('../../../services/pushService', () => ({ sendPushToUser: jest.fn().mockResolvedValue() }));

const request = require('supertest');
const app = require('../../../server');
const ServiceUser = require('../../../models/ServiceUser');
const {
  createTestUser,
  createTestHome,
  createTestService,
  createTestShift,
  getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;
const DAY = '2030-03-05';

describe('GET /api/shifts/:id/handover', () => {
  let home, otherHome, service, me, early, late, outsider;

  const makeShift = (overrides = {}) =>
    createTestShift({
      home_id: home._id,
      service_id: service._id,
      date: DAY,
      shift_type: 'day',
      required_staff_count: 2,
      ...overrides,
    });

  const handover = (shiftId, user = me) =>
    request(app).get(`/api/shifts/${shiftId}/handover`).set('Authorization', getAuthHeader(user._id));

  beforeEach(async () => {
    home = await createTestHome({ name: 'Oak House' });
    otherHome = await createTestHome({ name: 'Elm House' });
    service = await createTestService({ home_id: home._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
    const homes = [{ home_id: home._id, is_default: true }];
    me = await createTestUser({ email: email('me'), name: 'Me Worker', role: 'support_worker', homes });
    early = await createTestUser({ email: email('early'), name: 'Early Bird', phone: '+447700900001', role: 'support_worker', homes });
    late = await createTestUser({ email: email('late'), name: 'Night Owl', phone: '+447700900002', role: 'support_worker', homes });
    outsider = await createTestUser({ email: email('out'), name: 'Outsider', role: 'support_worker', homes });
  });

  test('lists who the shift is taken over from and handed over to, with phones', async () => {
    await makeShift({ start_time: '07:00', end_time: '14:00', assigned_staff: [{ user_id: early._id }] });
    const mine = await makeShift({ start_time: '14:00', end_time: '22:00', assigned_staff: [{ user_id: me._id }] });
    await makeShift({ start_time: '22:00', end_time: '07:00', shift_type: 'night-wake', assigned_staff: [{ user_id: late._id }] });
    // Other home at the same times — must be ignored.
    await createTestShift({
      home_id: otherHome._id, service_id: service._id, date: DAY, shift_type: 'day',
      start_time: '07:00', end_time: '14:00', required_staff_count: 1, assigned_staff: [{ user_id: outsider._id }],
    });

    const res = await handover(mine._id);
    expect(res.status).toBe(200);
    expect(res.body.previous.staff).toEqual([
      expect.objectContaining({ name: 'Early Bird', phone: '+447700900001', is_you: false }),
    ]);
    expect(res.body.next.staff).toEqual([
      expect.objectContaining({ name: 'Night Owl', phone: '+447700900002' }),
    ]);
  });

  test('overnight shift hands over to the next morning; gaps and drafts show no staff', async () => {
    const night = await makeShift({ start_time: '22:00', end_time: '07:00', shift_type: 'night-wake', assigned_staff: [{ user_id: me._id }] });
    await makeShift({ date: '2030-03-06', start_time: '07:00', end_time: '14:00', assigned_staff: [{ user_id: early._id }] });
    // Ends 3h before the night shift starts: outside the handover window.
    await makeShift({ start_time: '10:00', end_time: '19:00', assigned_staff: [{ user_id: late._id }] });

    const res = await handover(night._id);
    expect(res.status).toBe(200);
    expect(res.body.next.staff.map((s) => s.name)).toEqual(['Early Bird']);
    expect(res.body.previous.staff).toEqual([]);

    // Draft assignments are hidden from staff.
    const mine = await makeShift({ start_time: '14:00', end_time: '22:00', assigned_staff: [{ user_id: me._id }] });
    await makeShift({ start_time: '07:00', end_time: '14:00', assigned_staff: [{ user_id: outsider._id, is_draft: true }] });
    const res2 = await handover(mine._id);
    expect(res2.body.previous.staff).toEqual([]);
  });

  test('1-to-1 shifts hand over only to 1-to-1s for the same service user', async () => {
    const su = await ServiceUser.create({ name: 'Sam', home_id: home._id });
    const other = await ServiceUser.create({ name: 'Alex', home_id: home._id });
    const oneToOne = { shift_type: 'one_to_one', required_staff_count: 1 };
    const mine = await makeShift({ ...oneToOne, service_user_id: su._id, start_time: '10:00', end_time: '14:00', assigned_staff: [{ user_id: me._id }] });
    await makeShift({ ...oneToOne, service_user_id: su._id, start_time: '06:00', end_time: '10:00', assigned_staff: [{ user_id: early._id }] });
    await makeShift({ ...oneToOne, service_user_id: other._id, start_time: '14:00', end_time: '18:00', assigned_staff: [{ user_id: late._id }] });
    await makeShift({ start_time: '14:00', end_time: '22:00', assigned_staff: [{ user_id: outsider._id }] });

    const res = await handover(mine._id);
    expect(res.body.previous.staff.map((s) => s.name)).toEqual(['Early Bird']);
    expect(res.body.next.staff).toEqual([]);
  });

  test('staff not on the shift cannot view its handover', async () => {
    const mine = await makeShift({ start_time: '14:00', end_time: '22:00', assigned_staff: [{ user_id: me._id }] });
    const res = await handover(mine._id, outsider);
    expect(res.status).toBe(403);
  });
});
