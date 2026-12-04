process.env.NODE_ENV = 'test';

const SchedulingConflictService = require('../../../services/schedulingConflictService');
const { isLongShift } = require('../../../utils/longShift');
const { createTestUser, createTestHome } = require('../../../tests/utils/testHelpers');

const DATE = '2026-01-13';
let seq = 0;
const email = () => `longshift${Date.now()}${seq++}@example.com`;

describe('isLongShift', () => {
  test('over 8 working hours is long; 8h and below is not', () => {
    expect(isLongShift({ shift_type: 'long_day', start_time: '08:00', end_time: '20:00' })).toBe(true);
    expect(isLongShift({ shift_type: 'day', start_time: '08:00', end_time: '16:30' })).toBe(true);
    expect(isLongShift({ shift_type: 'day', start_time: '08:00', end_time: '16:00' })).toBe(false);
    expect(isLongShift({ shift_type: 'night-wake', start_time: '20:00', end_time: '08:00' })).toBe(true);
  });

  test('the sleep period of a sleep-in is not counted as work', () => {
    expect(isLongShift({ shift_type: 'night-sleep', start_time: '22:00', end_time: '09:00' })).toBe(false);
  });
});

describe('Long Shift skill on manual assignment', () => {
  let home;
  beforeEach(async () => {
    home = await createTestHome({ name: 'Maple House' });
  });

  const check = (user, start, end, shiftType = 'day') =>
    SchedulingConflictService.checkShiftAssignmentConflict(user._id, DATE, start, end, {
      homeId: home._id.toString(),
      shiftType,
    });

  test('staff without the skill are flagged on a 12h shift (admin-overridable)', async () => {
    const worker = await createTestUser({ email: email(), skills: [], homes: [{ home_id: home._id }] });
    const result = await check(worker, '08:00', '20:00', 'long_day');
    expect(result.conflictType).toBe('long_shift_not_qualified');
    expect(result.overridable).toBe(true);
  });

  test('staff without the skill can do an 8h shift', async () => {
    const worker = await createTestUser({ email: email(), skills: [], homes: [{ home_id: home._id }] });
    const result = await check(worker, '08:00', '16:00');
    expect(result.hasConflict).toBe(false);
  });

  test('staff with the skill can do a 12h shift', async () => {
    const worker = await createTestUser({ email: email(), skills: ['long_shift'], homes: [{ home_id: home._id }] });
    const result = await check(worker, '08:00', '20:00', 'long_day');
    expect(result.hasConflict).toBe(false);
  });
});
