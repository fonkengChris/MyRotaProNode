process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const Timetable = require('../../../models/Timetable');
const { buildTimetableSnapshot, applySnapshot } = require('../../../services/timetableSync');
const {
  createTestUser, createTestHome, createTestService, createTestShift, getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (p) => `${p}${Date.now()}${seq++}@example.com`;

async function seedTwoWeeks() {
  const home = await createTestHome({ name: 'Oak House' });
  const service = await createTestService({ home_id: home._id, category: 'personal_care', duration_hours: 12, max_staff_count: 5 });
  const admin = await createTestUser({ email: email('admin'), role: 'admin' });
  for (const date of ['2030-03-05', '2030-03-12']) {
    await createTestShift({
      home_id: home._id, service_id: service._id, date,
      start_time: '08:00', end_time: '20:00', shift_type: 'day'
    });
  }
  const timetable = new Timetable({
    name: 'Spring', home_ids: [home._id],
    start_date: new Date('2030-03-04'), end_date: new Date('2030-03-17'), total_weeks: 2,
    generated_by: admin._id, total_shifts: 0, total_hours: 0, total_assignments: 0, average_weekly_hours: 0
  });
  applySnapshot(timetable, await buildTimetableSnapshot(timetable));
  timetable.status = 'published';
  timetable.generation_completed_at = new Date();
  await timetable.save();
  return { home, admin, timetable };
}

describe('per-week timetable PDF', () => {
  it('exports one week per file, named by week', async () => {
    const { home, admin, timetable } = await seedTwoWeeks();
    const auth = getAuthHeader(admin);
    const url = `/api/timetables/${timetable._id}/homes/${home._id}/pdf`;

    const wk2 = await request(app).get(url).query({ week: 2 }).set('Authorization', auth).expect(200);
    expect(wk2.headers['content-type']).toMatch(/pdf/);
    expect(wk2.headers['content-disposition']).toContain('Spring_Oak_House_Week2_2030-03-11.pdf');

    const all = await request(app).get(url).set('Authorization', auth).expect(200);
    expect(all.headers['content-disposition']).toContain('Spring_Oak_House.pdf');
  });

  it('rejects a week outside the timetable', async () => {
    const { home, admin, timetable } = await seedTwoWeeks();
    const url = `/api/timetables/${timetable._id}/homes/${home._id}/pdf`;
    for (const week of [3, 0, 'abc']) {
      await request(app).get(url).query({ week }).set('Authorization', getAuthHeader(admin)).expect(400);
    }
  });
});
