/**
 * Delivers attendance reminders/escalations over two channels:
 *   1. In-app: creates Message documents (the existing 1:1 messaging the frontend polls).
 *   2. Web Push: best-effort via services/pushService.js so recipients get a native
 *      notification on their phone/computer (no-op when VAPID unconfigured).
 *
 * The Message model requires real from/to users, so:
 *   - staff reminder  -> from a manager of the home, to the late staff member.
 *   - escalation      -> from the late staff member, to each manager/admin.
 */
const moment = require('moment-timezone');
const User = require('../models/User');
const Message = require('../models/Message');
const ServiceUser = require('../models/ServiceUser');
const { sendPushToUser } = require('./pushService');
const { APP_TIMEZONE } = require('../utils/shiftTime');

function homeLabel(shift) {
  const h = shift.home_id;
  if (h && typeof h === 'object' && h.name) return h.name;
  return 'your home';
}

// Managers/admins who should receive escalations for a given home.
async function getManagementRecipients(homeId) {
  // Key workers supporting a service user in this home count too, even if they
  // aren't attached to the home directly.
  const serviceUserKeyWorkerIds = homeId ? await ServiceUser.getKeyWorkerIdsForHome(homeId) : [];
  return User.find({
    is_active: true,
    $or: [
      { role: 'admin' },
      // roleQueryValue also matches legacy home_manager rows that were never migrated.
      { role: User.roleQueryValue('key_worker'), 'homes.home_id': homeId },
      { role: User.roleQueryValue('key_worker'), _id: { $in: serviceUserKeyWorkerIds } },
    ],
  }).select('name email role');
}

async function safeSendMessage(fromId, toId, body) {
  if (!fromId || !toId) return;
  try {
    await Message.create({ from_user_id: fromId, to_user_id: toId, body });
  } catch (error) {
    console.error('[attendanceNotifications] Failed to create in-app message:', error.message);
  }
}

/**
 * 5-minute reminder to the late staff member.
 * @param {object} shift - Shift doc (home_id may be populated with a name).
 * @param {object} staffUser - populated user for the late assignment (name, email).
 */
async function notifyLateStaff(shift, staffUser) {
  if (!staffUser) return;

  const label = homeLabel(shift);
  const body = `Reminder: your shift at ${label} started at ${shift.start_time} and you haven't clocked in yet. Please clock in as soon as you arrive.`;

  // Use a manager/admin of the home as the in-app sender.
  const managers = await getManagementRecipients(shift.home_id && shift.home_id._id ? shift.home_id._id : shift.home_id);
  const sender = managers.find((m) => m.role === 'key_worker') || managers[0];

  await safeSendMessage(sender && sender._id, staffUser._id, body);

  await sendPushToUser(staffUser._id, {
    title: 'Clock-in reminder',
    body,
    url: '/dashboard',
    tag: `clock-in-${shift._id}`,
  });
}

/**
 * 15-minute escalation to management (key workers + all admins).
 * @param {object} shift - Shift doc (home_id may be populated with a name).
 * @param {object} staffUser - populated user for the late assignment.
 */
async function notifyManagement(shift, staffUser) {
  const label = homeLabel(shift);
  const staffName = staffUser && staffUser.name ? staffUser.name : 'A staff member';
  const body = `${staffName} has not clocked in 15 minutes after their ${shift.start_time} shift at ${label} (${shift.date}). Please follow up.`;

  const recipients = await getManagementRecipients(shift.home_id && shift.home_id._id ? shift.home_id._id : shift.home_id);

  for (const recipient of recipients) {
    // Don't message the late staff member even if they somehow hold a management role.
    if (staffUser && recipient._id.toString() === staffUser._id.toString()) continue;

    await safeSendMessage(staffUser && staffUser._id, recipient._id, body);

    await sendPushToUser(recipient._id, {
      title: `Missed clock-in — ${staffName}`,
      body,
      url: '/dashboard',
      tag: `escalation-${shift._id}`,
    });
  }
}

// "12 High Street, Leeds, LS1 2AB" from a populated home's location, or null.
function homeAddress(shift) {
  const loc = shift.home_id && typeof shift.home_id === 'object' ? shift.home_id.location : null;
  if (!loc) return null;
  const parts = [loc.address, loc.city, loc.postcode].map((p) => (p || '').trim()).filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/**
 * Upcoming-shift reminder to an assigned staff member, sent a few hours before start.
 * @param {object} shift - Shift doc with home_id populated (name, location) and, for
 *   1-to-1s, service_user_id populated (name).
 * @param {object} staffUser - populated user for the assignment.
 * @param {Date} start - the shift's start instant.
 */
async function notifyUpcomingShift(shift, staffUser, start) {
  if (!staffUser) return;

  const label = homeLabel(shift);
  const address = homeAddress(shift);
  const day = moment.tz(start, APP_TIMEZONE).format('dddd D MMMM');
  const serviceUser = shift.shift_type === 'one_to_one' && shift.service_user_id && shift.service_user_id.name
    ? ` (1-to-1 with ${shift.service_user_id.name})`
    : '';

  const lines = [
    `Reminder: you have an upcoming shift${serviceUser}.`,
    `Date: ${day}`,
    `Time: ${shift.start_time}–${shift.end_time}`,
    `Location: ${label}`,
  ];
  if (address) lines.push(`Address: ${address}`);
  const body = lines.join('\n');

  const homeId = shift.home_id && shift.home_id._id ? shift.home_id._id : shift.home_id;
  const managers = await getManagementRecipients(homeId);
  const sender = managers.find((m) => m.role === 'key_worker' && m._id.toString() !== staffUser._id.toString())
    || managers.find((m) => m._id.toString() !== staffUser._id.toString());

  await safeSendMessage(sender && sender._id, staffUser._id, body);

  await sendPushToUser(staffUser._id, {
    title: `Upcoming shift ${shift.start_time}–${shift.end_time} at ${label}`,
    body: address ? `${day}. ${address}` : day,
    url: '/my-schedule',
    tag: `pre-shift-${shift._id}`,
  });
}

async function getAdminRecipients() {
  return User.find({ is_active: true, role: 'admin' }).select('name email role');
}

// Message + push every admin (skipping the staff member themselves).
async function notifyAdmins(staffUser, body, push) {
  const admins = await getAdminRecipients();
  for (const admin of admins) {
    if (staffUser && admin._id.toString() === staffUser._id.toString()) continue;
    await safeSendMessage(staffUser && staffUser._id, admin._id, body);
    await sendPushToUser(admin._id, { url: '/dashboard', ...push });
  }
}

/**
 * Grace-period escalation to admins: the staff member is still clocked in
 * OVERTIME_ELIGIBLE_MINUTES after their scheduled shift end.
 */
async function notifyAdminsClockOutOverdue(shift, staffUser, graceMinutes) {
  const label = homeLabel(shift);
  const staffName = staffUser && staffUser.name ? staffUser.name : 'A staff member';
  const body = `${staffName} has not clocked out ${graceMinutes} minutes after their shift at ${label} ended (${shift.date}, ${shift.start_time}–${shift.end_time}). Any extra time only counts once an overtime request is approved.`;

  await notifyAdmins(staffUser, body, {
    title: `Not clocked out — ${staffName}`,
    body,
    tag: `clock-out-${shift._id}`,
  });
}

/** Tell admins a new overtime request is awaiting their validation. */
async function notifyAdminsOvertimeRequested(shift, staffUser, minutes, reason) {
  const label = homeLabel(shift);
  const staffName = staffUser && staffUser.name ? staffUser.name : 'A staff member';
  const body = `${staffName} requested ${minutes} min overtime for their ${shift.start_time}–${shift.end_time} shift at ${label} (${shift.date}). Reason: ${reason}. Please approve or deny it.`;

  await notifyAdmins(staffUser, body, {
    title: `Overtime request — ${staffName}`,
    body,
    tag: `overtime-${shift._id}`,
  });
}

/** Tell admins a staff member self-selected a shift that takes them over the weekly cap. */
async function notifyAdminsHoursCapRequested(shift, staffUser, projectedHours, capHours) {
  const label = homeLabel(shift);
  const staffName = staffUser && staffUser.name ? staffUser.name : 'A staff member';
  const hours = typeof projectedHours === 'number' ? `${projectedHours}h` : 'more than the limit';
  const body = `${staffName} selected the ${shift.start_time}–${shift.end_time} shift at ${label} (${shift.date}), taking their week to ${hours} paid (limit ${capHours}h). The shift is held for them until you approve or remove it on the dashboard.`;

  await notifyAdmins(staffUser, body, {
    title: `Weekly hours approval — ${staffName}`,
    body,
    tag: `hours-cap-${shift._id}-${staffUser ? staffUser._id : ''}`,
  });
}

/**
 * Tell a staff member that someone else started or ended their shift for them, with the
 * time recorded and the reason, so a wrong entry gets noticed.
 * @param {'start'|'end'} action
 */
async function notifyStaffClockRecorded(shift, staffUserId, recorder, action, time, reason) {
  if (!staffUserId || !recorder) return;
  const label = homeLabel(shift);
  const at = moment.tz(time, APP_TIMEZONE).format('HH:mm [on] ddd D MMM');
  const verb = action === 'start' ? 'started' : 'ended';
  const body = `${recorder.name} ${verb} your ${shift.start_time}–${shift.end_time} shift at ${label} (${shift.date}), recorded at ${at}. Reason: ${reason}. If this is wrong, please tell an admin.`;

  await safeSendMessage(recorder._id, staffUserId, body);
  await sendPushToUser(staffUserId, {
    title: `Shift ${verb} by ${recorder.name}`,
    body,
    url: '/my-schedule',
    tag: `clock-recorded-${shift._id}-${action}`,
  });
}

module.exports = {
  safeSendMessage,
  notifyStaffClockRecorded,
  notifyAdminsHoursCapRequested,
  notifyUpcomingShift,
  notifyLateStaff,
  notifyManagement,
  notifyAdminsClockOutOverdue,
  notifyAdminsOvertimeRequested,
  getManagementRecipients,
};
