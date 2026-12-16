/**
 * Holiday pay: hours worked on Christmas Day (25 Dec) or New Year's Day (1 Jan) are paid
 * at HOLIDAY_PAY_MULTIPLIER x the staff member's hourly rate.
 *
 * Only the time that actually falls on the holiday's calendar day (UK local time, midnight
 * to midnight) is enhanced, so a 24 Dec 20:00 – 25 Dec 08:00 night pays 8 of its hours at
 * the holiday rate. The sleep-in allowance and leave pay are not enhanced.
 */
const moment = require('moment-timezone');
const { APP_TIMEZONE } = require('./shiftTime');

const HOLIDAY_PAY_MULTIPLIER = 2;
// MM-DD of each enhanced-pay day.
const HOLIDAY_PAY_DAYS = new Set(['12-25', '01-01']);

function isHolidayPayDate(ymd) {
  return typeof ymd === 'string' && HOLIDAY_PAY_DAYS.has(ymd.slice(5, 10));
}

/** Hours of a { startMs, endMs } window that fall on a holiday-pay calendar day. */
function holidayHoursInWindow(window) {
  if (!window || !(window.endMs > window.startMs)) return 0;
  let ms = 0;
  let day = moment.tz(window.startMs, APP_TIMEZONE).startOf('day');
  while (day.valueOf() < window.endMs) {
    const next = day.clone().add(1, 'day');
    if (HOLIDAY_PAY_DAYS.has(day.format('MM-DD'))) {
      const from = Math.max(window.startMs, day.valueOf());
      const to = Math.min(window.endMs, next.valueOf());
      if (to > from) ms += to - from;
    }
    day = next;
  }
  return ms / 3600000;
}

/**
 * Holiday hours within a list of windows, scaled to the hours actually paid for them
 * (after the break deduction), so breaks are taken proportionally from holiday time.
 */
function holidayPaidHours(windows, paidHours) {
  const list = (windows || []).filter((w) => w && w.endMs > w.startMs);
  if (!list.length || !(paidHours > 0)) return 0;
  const total = list.reduce((sum, w) => sum + (w.endMs - w.startMs), 0) / 3600000;
  const holiday = list.reduce((sum, w) => sum + holidayHoursInWindow(w), 0);
  if (!(total > 0) || holiday <= 0) return 0;
  return paidHours * Math.min(1, holiday / total);
}

/** Holiday hours of approved overtime, taken as the time straight after the rostered end. */
function holidayOvertimeHours(rosteredEndMs, overtimeMinutes) {
  if (!(overtimeMinutes > 0) || !Number.isFinite(rosteredEndMs)) return 0;
  return holidayHoursInWindow({ startMs: rosteredEndMs, endMs: rosteredEndMs + overtimeMinutes * 60000 });
}

module.exports = {
  HOLIDAY_PAY_MULTIPLIER,
  HOLIDAY_PAY_DAYS,
  isHolidayPayDate,
  holidayHoursInWindow,
  holidayPaidHours,
  holidayOvertimeHours,
};
