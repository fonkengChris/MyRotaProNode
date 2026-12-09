process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const {
  createTestUser, createTestHome, createTestService, createTestShift, getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (p) => `${p}${Date.now()}${seq++}@example.com`;
const binary = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe('combined outreach timetable PDF', () => {
  let admin, worker, notts, derby;

  beforeEach(async () => {
    notts = await createTestHome({ name: 'Nottingham Outreach', service_type: 'community_outreach', location: { address: '1 A St', city: 'Nottingham', postcode: 'NG1 1AA' } });
    derby = await createTestHome({ name: 'Derby Outreach', service_type: 'community_outreach', location: { address: '1 B St', city: 'Derby ', postcode: 'DE1 1AA' } });
    await createTestHome({ name: 'Nottingham House', location: { address: '2 A St', city: 'Nottingham', postcode: 'NG1 1AB' } });
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    worker = await createTestUser({ email: email('sw'), homes: [{ home_id: notts._id, is_default: true }] });
    const service = await createTestService({ home_id: notts._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
    await createTestShift({ home_id: notts._id, service_id: service._id, date: '2026-11-03', start_time: '08:00', end_time: '09:00', shift_type: 'morning' });
  });

  test('lists cities with outreach homes only', async () => {
    const res = await request(app).get('/api/timetables/outreach/cities')
      .set('Authorization', getAuthHeader(admin._id)).expect(200);
    expect(res.body.map((c) => c.city)).toEqual(['Derby', 'Nottingham']);
    expect(res.body[1].homes.map((h) => h.name)).toEqual(['Nottingham Outreach']);
  });

  test('admin downloads a PDF per city (case-insensitive)', async () => {
    const res = await request(app).get('/api/timetables/outreach/pdf')
      .query({ city: 'nottingham', start_date: '2026-11-05', weeks: 2 })
      .set('Authorization', getAuthHeader(admin._id))
      .buffer(true).parse(binary)
      .expect(200);
    expect(res.headers['content-type']).toMatch(/pdf/);
    expect(res.headers['content-disposition']).toContain('Nottingham_Outreach_2026-11-02_2wk.pdf');
    expect(res.body.slice(0, 4).toString()).toBe('%PDF');
  });

  test('validates input and rejects non-admins', async () => {
    const auth = getAuthHeader(admin._id);
    await request(app).get('/api/timetables/outreach/pdf').query({ start_date: '2026-11-02' }).set('Authorization', auth).expect(400);
    await request(app).get('/api/timetables/outreach/pdf').query({ city: 'Derby', start_date: '2026-11-02', weeks: 9 }).set('Authorization', auth).expect(400);
    await request(app).get('/api/timetables/outreach/pdf').query({ city: 'Leeds', start_date: '2026-11-02' }).set('Authorization', auth).expect(404);
    await request(app).get('/api/timetables/outreach/pdf').query({ city: 'Derby', start_date: '2026-11-02' })
      .set('Authorization', getAuthHeader(worker._id)).expect(403);
  });
});
