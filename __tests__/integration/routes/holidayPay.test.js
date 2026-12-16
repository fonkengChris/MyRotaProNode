// Ensure test environment is set before importing server
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-key-for-testing-purposes-only';
process.env.JWT_EXPIRES_IN = '7d';

const request = require('supertest');
const app = require('../../../server');
const { holidayHoursInWindow, isHolidayPayDate } = require('../../../utils/holidayPay');
const { shiftWindow } = require('../../../utils/oneToOne');
const {
  createTestUser,
  createTestHome,
  createTestService,
  createTestShift,
  getAuthHeader,
} = require('../../../tests/utils/testHelpers');

let seq = 0;
const email = (prefix) => `${prefix}${Date.now()}${seq++}@example.com`;

describe('holidayHoursInWindow', () => {
  const win = (date, start, end) => shiftWindow({ date, start_time: start, end_time: end });

  test('counts only the time on 25 Dec / 1 Jan (UK local)', () => {
    expect(isHolidayPayDate('2026-12-25')).toBe(true);
    expect(isHolidayPayDate('2027-01-01')).toBe(true);
    expect(isHolidayPayDate('2026-12-26')).toBe(false);
    expect(holidayHoursInWindow(win('2026-12-25', '08:00', '16:00'))).toBe(8);
    expect(holidayHoursInWindow(win('2026-12-24', '20:00', '08:00'))).toBe(8);
    expect(holidayHoursInWindow(win('2026-12-25', '20:00', '08:00'))).toBe(4);
    expect(holidayHoursInWindow(win('2026-12-31', '22:00', '06:00'))).toBe(6);
    expect(holidayHoursInWindow(win('2026-12-23', '08:00', '16:00'))).toBe(0);
  });
});

describe('payroll holiday double pay', () => {
  let admin, worker, home, service;

  beforeEach(async () => {
    home = await createTestHome({ name: 'Home A' });
    admin = await createTestUser({ role: 'admin', email: email('admin') });
    worker = await createTestUser({ email: email('sw'), homes: [{ home_id: home._id }] });
    service = await createTestService({ home_id: home._id, category: 'personal_care', duration_hours: 8, max_staff_count: 5 });
  });

  const shift = (date, start_time, end_time, shift_type) =>
    createTestShift({
      home_id: home._id,
      service_id: service._id,
      date,
      start_time,
      end_time,
      shift_type,
      assigned_staff: [{ user_id: worker._id }],
    });

  const payrollRow = async (start, end) => {
    const res = await request(app)
      .get('/api/payroll')
      .set('Authorization', getAuthHeader(admin._id))
      .query({ start_date: start, end_date: end, home_id: home._id.toString(), mode: 'draft' })
      .expect(200);
    return { row: res.body.records.find((r) => r.user_id === worker._id.toString()), totals: res.body.totals };
  };

  test('a Christmas Day shift is paid entirely at double time', async () => {
    await shift('2026-12-25', '08:00', '16:00', 'day');
    const { row, totals } = await payrollRow('2026-12-25', '2026-12-25');
    expect(row.holiday_hours).toBeCloseTo(row.paid_hours, 2);
    expect(row.holiday_premium).toBeCloseTo(row.paid_hours * row.hourly_rate, 2);
    expect(row.gross_pay).toBeCloseTo(row.paid_hours * row.hourly_rate * 2, 2);
    expect(totals.total_holiday_premium).toBeCloseTo(row.holiday_premium, 2);
  });

  test('an ordinary day earns no holiday pay', async () => {
    await shift('2026-12-23', '08:00', '16:00', 'day');
    const { row } = await payrollRow('2026-12-23', '2026-12-23');
    expect(row.holiday_hours).toBe(0);
    expect(row.holiday_premium).toBe(0);
    expect(row.gross_pay).toBeCloseTo(row.paid_hours * row.hourly_rate, 2);
  });

  test("a New Year's Eve night only doubles the hours after midnight", async () => {
    await shift('2026-12-31', '22:00', '06:00', 'night-wake');
    const { row } = await payrollRow('2026-12-31', '2026-12-31');
    expect(row.holiday_hours).toBeCloseTo((row.paid_hours * 6) / 8, 2);
  });

  test('a Christmas Eve sleep-in pays its awake hours (before midnight) at the normal rate', async () => {
    await shift('2026-12-24', '20:00', '08:00', 'night-sleep');
    const { row } = await payrollRow('2026-12-24', '2026-12-24');
    expect(row.night_hours).toBe(3);
    expect(row.holiday_hours).toBe(0);
    expect(row.sleep_in_pay).toBe(55);
  });
});
