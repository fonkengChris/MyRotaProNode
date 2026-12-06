/**
 * In-process attendance scheduler. Runs every minute and, for shifts that have started
 * without a clock-in, sends:
 *   - a reminder to the staff member once they are REMINDER_MINUTES late, and
 *   - an escalation to management once they are ESCALATION_MINUTES late.
 *
 * Idempotency: each notice is guarded by a per-assignment `*_sent_at` stamp, so even
 * though the cron fires every minute each notice is sent exactly once. Once a staff
 * member clocks in, `attendance_status` leaves 'not_started' and the assignment is
 * skipped. Shifts whose end has passed with no clock-in are marked 'missed'.
 *
 * It also watches clock-OUTs: anyone still clocked in OVERTIME_ELIGIBLE_MINUTES (15) after
 * their scheduled end triggers a one-off notice to admins (`clock_out_escalation_sent_at`).
 *
 * A 1-to-1 assignment covered by the staff member's own background shift inherits that
 * shift's attendance (see utils/oneToOne.js), so it gets no reminders and is never
 * marked missed; the background shift is checked as usual.
 *
 * Before a shift, each assigned staff member gets one upcoming-shift reminder
 * PRE_SHIFT_REMINDER_MINUTES (default 180 = 3h) ahead, with the date, start/end time and
 * the home's name and address (`pre_shift_reminder_sent_at`). Someone assigned inside that
 * window is reminded on the next tick; once the shift has started they aren't.
 *
 * NOTE: this assumes a single worker process. Running multiple dynos/instances would
 * double-send; add a distributed lock before scaling out.
 */
const cron = require('node-cron');
const moment = require('moment-timezone');
const Shift = require('../models/Shift');
const {
  APP_TIMEZONE,
  OVERTIME_ELIGIBLE_MINUTES,
  shiftStartDate,
  shiftEndDate,
} = require('../utils/shiftTime');
const {
  notifyUpcomingShift,
  notifyLateStaff,
  notifyManagement,
  notifyAdminsClockOutOverdue,
} = require('./attendanceNotifications');
const { isOneToOne, isCoveredByBackground } = require('../utils/oneToOne');
const { isDraftAssignment } = require('../utils/draftAssignments');

const REMINDER_MINUTES = parseInt(process.env.ATTENDANCE_REMINDER_MINUTES, 10) || 5;
const ESCALATION_MINUTES = parseInt(process.env.ATTENDANCE_ESCALATION_MINUTES, 10) || 15;
const PRE_SHIFT_REMINDER_MINUTES = parseInt(process.env.PRE_SHIFT_REMINDER_MINUTES, 10) || 180;

let task = null;

async function runAttendanceCheck(now = new Date()) {
  await runPreShiftReminderCheck(now);
  await runClockInCheck(now);
  await runClockOutCheck(now);
}

async function saveShift(shift) {
  try {
    await shift.save();
  } catch (error) {
    console.error('[attendanceScheduler] Failed to save shift', shift._id.toString(), error.message);
  }
}

async function runClockInCheck(now) {
  const today = moment.tz(now, APP_TIMEZONE).format('YYYY-MM-DD');
  const yesterday = moment.tz(now, APP_TIMEZONE).subtract(1, 'day').format('YYYY-MM-DD');

  // Only shifts that still have someone awaiting clock-in are worth scanning.
  // Match on clock_in_time: null (also matches docs predating the attendance fields).
  const shifts = await Shift.find({
    date: { $in: [yesterday, today] },
    is_active: true,
    'assigned_staff.clock_in_time': null,
  })
    .populate('assigned_staff.user_id', 'name email role')
    .populate('home_id', 'name');

  for (const shift of shifts) {
    let dirty = false;
    const start = shiftStartDate(shift);
    const end = shiftEndDate(shift);
    const minutesLate = (now.getTime() - start.getTime()) / 60000;

    if (minutesLate < REMINDER_MINUTES) continue; // shift not yet late enough

    for (const assignment of shift.assigned_staff) {
      if (assignment.status === 'declined' || isDraftAssignment(assignment)) continue;
      if (assignment.clock_in_time) continue; // already clocked in
      if (assignment.attendance_status === 'missed') continue; // already resolved
      if (Shift.isAwaitingApproval(assignment)) continue; // can't clock in until approved

      const staffUser = assignment.user_id && assignment.user_id._id ? assignment.user_id : null;

      if (isOneToOne(shift)) {
        const staffId = staffUser ? staffUser._id : assignment.user_id;
        if (staffId && (await isCoveredByBackground(shift, staffId))) continue;
      }

      // Shift already ended and they never clocked in -> mark missed, stop reminding.
      if (now > end) {
        assignment.attendance_status = 'missed';
        dirty = true;
        continue;
      }

      if (minutesLate >= REMINDER_MINUTES && !assignment.clock_in_reminder_sent_at) {
        await notifyLateStaff(shift, staffUser);
        assignment.clock_in_reminder_sent_at = now;
        dirty = true;
      }

      if (minutesLate >= ESCALATION_MINUTES && !assignment.clock_in_escalation_sent_at) {
        await notifyManagement(shift, staffUser);
        assignment.clock_in_escalation_sent_at = now;
        dirty = true;
      }
    }

    if (dirty) await saveShift(shift);
  }
}

// Shifts starting within the next PRE_SHIFT_REMINDER_MINUTES -> remind each assignee once.
async function runPreShiftReminderCheck(now) {
  const local = moment.tz(now, APP_TIMEZONE);
  const horizon = local.clone().add(PRE_SHIFT_REMINDER_MINUTES, 'minutes');
  const dates = [...new Set([local.format('YYYY-MM-DD'), horizon.format('YYYY-MM-DD')])];

  const shifts = await Shift.find({
    date: { $in: dates },
    is_active: true,
    assigned_staff: {
      $elemMatch: {
        pre_shift_reminder_sent_at: null,
        clock_in_time: null,
        status: { $ne: 'declined' },
        is_draft: { $ne: true },
      },
    },
  })
    .populate('assigned_staff.user_id', 'name email role')
    .populate('home_id', 'name location')
    .populate('service_user_id', 'name');

  for (const shift of shifts) {
    const start = shiftStartDate(shift);
    const minutesUntil = (start.getTime() - now.getTime()) / 60000;
    if (minutesUntil <= 0 || minutesUntil > PRE_SHIFT_REMINDER_MINUTES) continue;

    let dirty = false;
    for (const assignment of shift.assigned_staff) {
      if (assignment.status === 'declined' || isDraftAssignment(assignment)) continue;
      if (assignment.pre_shift_reminder_sent_at || assignment.clock_in_time) continue;
      if (Shift.isAwaitingApproval(assignment)) continue; // not confirmed for them yet

      const staffUser = assignment.user_id && assignment.user_id._id ? assignment.user_id : null;
      if (!staffUser) continue;

      // A 1-to-1 inside the staff member's own background shift: they're already on site.
      if (isOneToOne(shift) && (await isCoveredByBackground(shift, staffUser._id))) {
        assignment.pre_shift_reminder_sent_at = now;
        dirty = true;
        continue;
      }

      await notifyUpcomingShift(shift, staffUser, start);
      assignment.pre_shift_reminder_sent_at = now;
      dirty = true;
    }

    if (dirty) await saveShift(shift);
  }
}

// Staff still clocked in past the grace period after scheduled end -> notify admins once.
async function runClockOutCheck(now) {
  const today = moment.tz(now, APP_TIMEZONE).format('YYYY-MM-DD');
  const yesterday = moment.tz(now, APP_TIMEZONE).subtract(1, 'day').format('YYYY-MM-DD');

  const shifts = await Shift.find({
    date: { $in: [yesterday, today] },
    is_active: true,
    assigned_staff: {
      $elemMatch: {
        clock_in_time: { $ne: null },
        clock_out_time: null,
        clock_out_escalation_sent_at: null,
      },
    },
  })
    .populate('assigned_staff.user_id', 'name email role')
    .populate('home_id', 'name');

  for (const shift of shifts) {
    const minutesOver = (now.getTime() - shiftEndDate(shift).getTime()) / 60000;
    if (minutesOver < OVERTIME_ELIGIBLE_MINUTES) continue;

    let dirty = false;
    for (const assignment of shift.assigned_staff) {
      if (assignment.status === 'declined' || isDraftAssignment(assignment)) continue;
      if (!assignment.clock_in_time || assignment.clock_out_time) continue;
      if (assignment.clock_out_escalation_sent_at) continue;

      const staffUser = assignment.user_id && assignment.user_id._id ? assignment.user_id : null;
      await notifyAdminsClockOutOverdue(shift, staffUser, OVERTIME_ELIGIBLE_MINUTES);
      assignment.clock_out_escalation_sent_at = now;
      dirty = true;
    }

    if (dirty) await saveShift(shift);
  }
}

function startAttendanceScheduler() {
  if (task) return task;
  console.log(`🕒 Attendance scheduler started (pre-shift ${PRE_SHIFT_REMINDER_MINUTES}m / reminder ${REMINDER_MINUTES}m / escalation ${ESCALATION_MINUTES}m / clock-out grace ${OVERTIME_ELIGIBLE_MINUTES}m, tz ${APP_TIMEZONE}).`);
  task = cron.schedule('* * * * *', async () => {
    try {
      await runAttendanceCheck();
    } catch (error) {
      console.error('[attendanceScheduler] runAttendanceCheck failed:', error.message);
    }
  });
  return task;
}

function stopAttendanceScheduler() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = { startAttendanceScheduler, stopAttendanceScheduler, runAttendanceCheck };
