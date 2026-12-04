const { getShiftHourBreakdown } = require('./shiftHours');

// Staff skill that qualifies someone for long shifts. Staff without it may only work shifts of
// up to LONG_SHIFT_MAX_HOURS working hours. Enforced on manual assignment, copy week, shift
// swaps (services/schedulingConflictService.js, admin-overridable) and by the auto-generate
// solver (services/aiSolver.js, hard).
const LONG_SHIFT_SKILL = 'long_shift';
const LONG_SHIFT_MAX_HOURS = 8;

/**
 * Working hours of a shift: its rostered length, minus the sleep period of a `night-sleep`
 * shift (sleep is not work, so a sleep-in alone doesn't make a shift "long").
 */
function workingHours(shift) {
  return getShiftHourBreakdown({
    shift_type: shift.shift_type,
    start_time: shift.start_time,
    end_time: shift.end_time,
  }).paid_work_hours;
}

/** Whether a shift is longer than LONG_SHIFT_MAX_HOURS working hours (e.g. a 12h day). */
function isLongShift(shift) {
  if (!shift || !shift.start_time || !shift.end_time) return false;
  return workingHours(shift) > LONG_SHIFT_MAX_HOURS + 1e-9;
}

function hasLongShiftSkill(user) {
  return !!(user && Array.isArray(user.skills) && user.skills.includes(LONG_SHIFT_SKILL));
}

/** Whether `user` may work `shift` under the long-shift rule. */
function canWorkShiftLength(user, shift) {
  return !isLongShift(shift) || hasLongShiftSkill(user);
}

module.exports = {
  LONG_SHIFT_SKILL,
  LONG_SHIFT_MAX_HOURS,
  workingHours,
  isLongShift,
  hasLongShiftSkill,
  canWorkShiftLength,
};
