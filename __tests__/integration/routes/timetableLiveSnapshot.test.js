process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const Shift = require('../../../models/Shift');
const User = require('../../../models/User');
const Timetable = require('../../../models/Timetable');
const { buildTimetableSnapshot, applySnapshot, withLiveSnapshot } = require('../../../services/timetableSync');
const {
  createTestUser, createTestHome, createTestService, createTestShift, getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (p) => `${p}${Date.now()}${seq++}@example.com`;

async function seed(status) {
  const home = await createTestHome();
  const service = await createTestService({ home_id: home._id, category: 'personal_care', duration_hours: 12, max_staff_count: 5 });
  const admin = await createTestUser({ email: email('admin'), role: 'admin' });
  const worker = await createTestUser({
    name: 'Anna Carter', email: email('sw'), role: 'support_worker', type: 'fulltime',
    homes: [{ home_id: home._id, is_default: true }]
  });
  const shift = await createTestShift({
    home_id: home._id, service_id: service._id, date: '2030-03-05',
    start_time: '08:00', end_time: '20:00', shift_type: 'day'
  });
  shift.assignStaff(worker._id);
  await shift.save();

  const timetable = new Timetable({
    name: 'Live snapshot test', home_ids: [home._id],
    start_date: new Date('2030-03-04'), end_date: new Date('2030-03-10'), total_weeks: 1,
    generated_by: admin._id, total_shifts: 0, total_hours: 0, total_assignments: 0, average_weekly_hours: 0
  });
  applySnapshot(timetable, await buildTimetableSnapshot(timetable));
  timetable.status = status;
  timetable.generation_completed_at = new Date();
  await timetable.save();
  return { home, admin, worker, shift, timetable };
}

describe('timetable view and PDF use live shift data', () => {
  it('shows edits the stored snapshot missed', async () => {
    const { home, admin, worker, shift, timetable } = await seed('published');

    // Changes the background sync never sees: raw writes skip the model hooks, and a
    // staff rename doesn't touch any Shift.
    await Shift.collection.updateOne({ _id: shift._id }, { $set: { end_time: '18:00' } });
    await User.collection.updateOne({ _id: worker._id }, { $set: { name: 'Anna Brown' } });

    const stored = await Timetable.findById(timetable._id);
    expect(stored.weekly_rotas[0].shifts[0].end_time).toBe('20:00');

    const auth = getAuthHeader(admin);
    const res = await request(app).get(`/api/timetables/${timetable._id}`).set('Authorization', auth).expect(200);
    const viewShift = res.body.weekly_rotas[0].shifts[0];
    expect(viewShift.end_time).toBe('18:00');
    expect(viewShift.assigned_staff[0].name).toBe('Anna Brown');
    expect(res.body.status).toBe('published');

    const pdf = await request(app).get(`/api/timetables/${timetable._id}/homes/${home._id}/pdf`)
      .set('Authorization', auth).expect(200);
    expect(pdf.headers['content-type']).toMatch(/pdf/);

    // The stale stored copy is caught up in the background.
    const deadline = Date.now() + 6000;
    let caughtUp;
    while (Date.now() < deadline) {
      caughtUp = await Timetable.findById(timetable._id);
      if (caughtUp.weekly_rotas[0].shifts[0].end_time === '18:00') break;
      await new Promise(r => setTimeout(r, 100));
    }
    expect(caughtUp.weekly_rotas[0].shifts[0].end_time).toBe('18:00');
    expect(caughtUp.weekly_rotas[0].shifts[0].assigned_staff[0].name).toBe('Anna Brown');
  });

  it('keeps archived timetables frozen', async () => {
    const { shift, timetable } = await seed('archived');
    await Shift.collection.updateOne({ _id: shift._id }, { $set: { end_time: '18:00' } });

    const t = await withLiveSnapshot(await Timetable.findById(timetable._id));
    expect(t.weekly_rotas[0].shifts[0].end_time).toBe('20:00');
  });

  it('unarchive restores the status and picks up edits made while archived', async () => {
    const { admin, worker, shift, timetable } = await seed('archived');
    await Timetable.collection.updateOne({ _id: timetable._id }, { $set: { published_at: new Date() } });
    await Shift.collection.updateOne({ _id: shift._id }, { $set: { end_time: '18:00' } });

    const auth = getAuthHeader(admin);
    const res = await request(app).post(`/api/timetables/${timetable._id}/unarchive`).set('Authorization', auth).expect(200);
    expect(res.body.status).toBe('published');
    expect(res.body.weekly_rotas[0].shifts[0].end_time).toBe('18:00');

    // Only archived timetables can be unarchived, and only by admins.
    await request(app).post(`/api/timetables/${timetable._id}/unarchive`).set('Authorization', auth).expect(400);
    await request(app).post(`/api/timetables/${timetable._id}/unarchive`).set('Authorization', getAuthHeader(worker)).expect(403);
  });

  it('unarchive of a never-published timetable returns it to generated', async () => {
    const { admin, timetable } = await seed('archived');
    const res = await request(app).post(`/api/timetables/${timetable._id}/unarchive`)
      .set('Authorization', getAuthHeader(admin)).expect(200);
    expect(res.body.status).toBe('generated');
  });
});
