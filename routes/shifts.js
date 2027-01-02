const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const moment = require('moment-timezone');

const CAP_CONFLICT = 'fulltime_weekly_cap_exceeded';
// Rule breaks a staff member's own shift selection may go ahead with, pending review.
const SELF_SELECT_REVIEWABLE = new Set(['insufficient_rest', CAP_CONFLICT]);
const Shift = require('../models/Shift');
const ServiceUser = require('../models/ServiceUser');
const User = require('../models/User');
const SolverSettings = require('../models/SolverSettings');
const { notifyAdminsShiftReview, notifyStaffClockRecorded } = require('../services/attendanceNotifications');
const {
  queueShiftChanges,
  queueForAssignees,
  queueShiftEdited,
} = require('../services/shiftChangeNotifications');
const { requireRole, requireAccess, hasAccess, canReachHome, keyWorkerOutOfScope, reachesAllHomes, getUserHomeIds } = require('../middleware/auth');
const {
  shiftStartDate,
  shiftEndDate,
  EARLY_CLOCK_IN_MINUTES,
  OVERTIME_ELIGIBLE_MINUTES,
  LATE_ARRIVAL_MINUTES,
  APP_TIMEZONE,
} = require('../utils/shiftTime');
const {
  isOneToOne,
  isCoveredByBackground,
} = require('../utils/oneToOne');
const {
  isDraftAssignment,
  isLiveAssignment,
  liveAssignmentMatch,
  stripDraftAssignments,
} = require('../utils/draftAssignments');
const {
  publishDraftAssignments,
  findUnpublishedTimetable,
  draftContextForShift,
  isoWeekRange,
} = require('../services/draftPublishing');
const { getShiftHandover } = require('../services/shiftHandover');
const { isKeyWorkerShift, worksInAllHomes, STAFF_ROTA_FILTER, KEY_WORKER_ROTA_FILTER } = require('../utils/rotaKind');

// Draft (unpublished auto-generated) assignments are shown only to rota editors, and only
// when asked for (the Rota Editor). Everything else, My Schedule included, sees live work.
function wantsDrafts(req) {
  return String(req.query.include_drafts) === 'true' && hasAccess(req.user, 'rota', 'view');
}

// Resolve the target staff member for a clock action: support workers may only act on
// themselves; managers/admins/senior staff may pass a user_id to act on someone's behalf.
// Who may start or end a shift for someone else: admins always, and key workers whose
// access has clock_for_others on (see KeyWorkerAccessSettings). Nobody else.
function canClockForOthers(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const access = user.role === 'key_worker' && user.$locals && user.$locals.keyWorkerAccess;
  return !!access && access.clock_for_others === 'visible';
}

// Whether clock_for_others reaches this home: admins and all-homes key workers reach every
// home; own-homes key workers reach getUserHomeIds.
function clockScopeReaches(user, homeId) {
  if (user.role === 'admin') return true;
  if (user.$locals.keyWorkerAccess.home_scope === 'all') return true;
  return !!homeId && getUserHomeIds(user).includes(String(homeId._id || homeId));
}

const guardClockForOthers = (req, res, next) =>
  canClockForOthers(req.user)
    ? next()
    : res.status(403).json({ error: 'Your access level does not allow this. Please ask an admin.' });

// Whose attendance a clock-in/out call changes. Acting for someone else (body.user_id) needs
// canClockForOthers, a reason, and takes an optional `time` (defaults to now, never future).
function resolveClockTarget(req) {
  const currentUser = req.user;
  const body = req.body || {};
  const requestedId = body.user_id ? String(body.user_id) : null;

  if (!requestedId || requestedId === currentUser._id.toString()) {
    return { userId: currentUser._id.toString(), onBehalf: false };
  }
  if (!canClockForOthers(currentUser)) {
    return { status: 403, error: 'Insufficient permissions. You can only clock in/out for yourself.' };
  }

  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) {
    return { status: 400, error: 'Please give a reason for starting or ending this shift for them' };
  }
  if (reason.length > 500) {
    return { status: 400, error: 'Reason cannot exceed 500 characters' };
  }

  const time = body.time ? new Date(body.time) : new Date();
  if (Number.isNaN(time.getTime())) {
    return { status: 400, error: 'Invalid time' };
  }
  // A minute of slack for clock drift between the browser and the server.
  if (time.getTime() > Date.now() + 60000) {
    return { status: 400, error: 'The time cannot be in the future' };
  }
  return { userId: requestedId, onBehalf: true, time, reason };
}

// Tell the staff member someone else recorded their start/end. Never fails the request.
function notifyClockRecorded(shift, target, recorder, action) {
  Shift.populate(shift.toObject(), { path: 'home_id', select: 'name' })
    .then((populated) =>
      notifyStaffClockRecorded(populated, target.userId, recorder, action, target.time, target.reason)
    )
    .catch((error) => console.error('Failed to notify staff of recorded clock time:', error.message));
}

const OUT_OF_SCOPE = { error: 'Access denied. You can only manage shifts for your own home.' };

// Blocks key workers from a shift whose home is outside their scope.
async function checkShiftHome(req, res, next) {
  try {
    if (req.user.role !== 'key_worker') return next();
    const shift = await Shift.findById(req.params.id).select('home_id');
    if (shift && keyWorkerOutOfScope(req.user, 'rota', shift.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }
    next();
  } catch (error) {
    res.status(400).json({ error: 'Invalid shift' });
  }
}

// Get all shifts
router.get('/', async (req, res) => {
  try {
    const { home_id, service_id, service_user_id, kind, rota, date, start_date, end_date, user_id } = req.query;
    const includeDrafts = wantsDrafts(req);
    const filter = {};
    
    // Validate home_id if provided
    if (home_id && home_id !== 'undefined' && home_id !== 'null') {
      filter.home_id = home_id;
    }
    if (service_id && service_id !== 'undefined' && service_id !== 'null') {
      filter.service_id = service_id;
    }
    if (service_user_id && service_user_id !== 'undefined' && service_user_id !== 'null') {
      filter.service_user_id = service_user_id;
    }
    // kind: one_to_one | background (staff-rota non-1:1) | key_worker. rota: staff | key_worker.
    // With neither, every shift is returned (My Schedule shows a key worker their visits too).
    if (kind === 'one_to_one') filter.shift_type = 'one_to_one';
    if (kind === 'background') Object.assign(filter, { shift_type: { $ne: 'one_to_one' }, ...STAFF_ROTA_FILTER });
    if (kind === 'key_worker' || rota === 'key_worker') Object.assign(filter, KEY_WORKER_ROTA_FILTER);
    if (rota === 'staff') Object.assign(filter, STAFF_ROTA_FILTER);
    if (date) filter.date = date;
    if (start_date || end_date) {
      filter.date = {};
      if (start_date) filter.date.$gte = start_date;
      if (end_date) filter.date.$lte = end_date;
    }
    
    // If user_id is provided, filter by assigned staff
    if (user_id && user_id !== 'undefined' && user_id !== 'null') {
      if (includeDrafts) filter['assigned_staff.user_id'] = user_id;
      else filter.assigned_staff = { $elemMatch: liveAssignmentMatch(user_id) };
    }

    // A key worker's own shifts are always theirs to see; anyone else's follow home scope.
    if (req.user.role === 'key_worker' && String(user_id) !== req.user._id.toString() && !reachesAllHomes(req.user, 'rota')) {
      if (filter.home_id) {
        if (!canReachHome(req.user, 'rota', filter.home_id)) return res.status(403).json(OUT_OF_SCOPE);
      } else {
        filter.home_id = { $in: getUserHomeIds(req.user) };
      }
    }
    
    const shifts = await Shift.find(filter)
      .populate('service_id', 'name')
      .populate('service_user_id', 'name')
      .populate('service_user_ids', 'name');
    res.json(includeDrafts ? shifts : shifts.map(stripDraftAssignments));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch shifts' });
  }
});

// Get available shifts for staff selection
router.get('/available', requireAccess('shift_selection', 'visible'), async (req, res) => {
  try {
    const { user_id, start_date, end_date, home_ids } = req.query;
    
    if (!user_id || !start_date || !end_date) {
      return res.status(400).json({ 
        error: 'Missing required parameters: user_id, start_date, end_date' 
      });
    }

    // Get user's homes if home_ids not provided
    let targetHomeIds = [];
    const user = await User.findById(user_id).select('homes role');
    if (worksInAllHomes(user)) {
      // Key workers can work in every home, whatever homes are on their profile.
      const Home = require('../models/Home');
      targetHomeIds = (await Home.find({ is_active: { $ne: false } }).distinct('_id')).map(String);
    } else if (home_ids) {
      targetHomeIds = home_ids.split(',').filter(id => id && id !== 'undefined' && id !== 'null');
    } else if (user && user.homes) {
      targetHomeIds = user.homes.map(home => home.home_id.toString());
    }

    if (targetHomeIds.length === 0) {
      return res.json([]);
    }

    // Get shifts that need more staff in user's homes
    const shifts = await Shift.find({
      home_id: { $in: targetHomeIds },
      date: { $gte: start_date, $lte: end_date },
      is_active: true
    }).populate('service_id', 'name').populate('home_id', 'name');

    // Filter to shifts that need more staff and user isn't already assigned to.
    // 1-to-1 shifts are admin-assigned, never offered for self-selection.
    const availableShifts = shifts.filter(shift => {
      if (isOneToOne(shift) || isKeyWorkerShift(shift)) return false;
      const currentAssignments = shift.assigned_staff || [];
      const requiredStaff = shift.required_staff_count || 1;
      
      // Check if shift needs more staff
      if (currentAssignments.length >= requiredStaff) return false;
      
      // Check if user is already assigned to this shift
      const isAlreadyAssigned = currentAssignments.some(assignment => 
        assignment.user_id.toString() === user_id
      );
      
      return !isAlreadyAssigned;
    });

    // Drafts still count towards a shift being full above, but staff don't see who holds them.
    res.json(availableShifts.map(stripDraftAssignments));
  } catch (error) {
    console.error('Error fetching available shifts:', error);
    res.status(500).json({ error: 'Failed to fetch available shifts' });
  }
});

// Get clock-in / clock-out logs across all staff (Clock-In Analysis page).
// Flattens each assigned staff member's attendance into one log row per shift.
// Admins, and key workers with clock_for_others (limited to their home scope).
// view=today: shifts dated today plus last night's shifts still running; dates are ignored.
router.get(
  '/attendance/logs',
  requireRole(['admin', 'key_worker']),
  guardClockForOthers,
  async (req, res) => {
    try {
      const { home_id, start_date, end_date, status, view } = req.query;
      const todayView = view === 'today';
      const filter = { is_active: true };

      const requestedHome = home_id && home_id !== 'undefined' && home_id !== 'null' ? String(home_id) : null;
      if (req.user.role === 'key_worker' && req.user.$locals.keyWorkerAccess.home_scope !== 'all') {
        const own = getUserHomeIds(req.user);
        filter.home_id = { $in: requestedHome ? own.filter((id) => id === requestedHome) : own };
      } else if (requestedHome) {
        filter.home_id = requestedHome;
      }

      const now = new Date();
      const today = moment.tz(now, APP_TIMEZONE).format('YYYY-MM-DD');
      const yesterday = moment.tz(now, APP_TIMEZONE).subtract(1, 'day').format('YYYY-MM-DD');
      if (todayView) {
        filter.date = { $gte: yesterday, $lte: today };
      } else if (start_date || end_date) {
        filter.date = {};
        if (start_date) filter.date.$gte = start_date;
        if (end_date) filter.date.$lte = end_date;
      }

      const shifts = await Shift.find(filter)
        .populate('home_id', 'name')
        .populate('service_id', 'name')
        .populate('assigned_staff.user_id', 'name email role')
        .populate('assigned_staff.clock_in_recorded_by', 'name')
        .populate('assigned_staff.clock_out_recorded_by', 'name')
        .sort({ date: -1, start_time: -1 });

      const logs = [];
      for (const shift of shifts) {
        const scheduledStart = shiftStartDate(shift);
        const scheduledEnd = shiftEndDate(shift);
        // Yesterday's shifts only count in the today view while they're still running.
        if (todayView && shift.date !== today && scheduledEnd <= now) continue;

        for (const a of shift.assigned_staff || []) {
          if (a.status === 'declined' || isDraftAssignment(a)) continue;

          // Skip staff who were never scheduled to a real attendance state.
          const attendanceStatus = a.attendance_status || 'not_started';
          if (status && status !== 'all' && attendanceStatus !== status) continue;

          const clockIn = a.clock_in_time ? new Date(a.clock_in_time) : null;
          const clockOut = a.clock_out_time ? new Date(a.clock_out_time) : null;

          // Minutes late = clock-in past scheduled start (0 if early / on time / absent).
          const minutesLate = clockIn
            ? Math.max(0, Math.round((clockIn.getTime() - scheduledStart.getTime()) / 60000))
            : 0;
          // Minutes over = clock-out past scheduled end (0 if on time / early).
          const minutesOver = clockOut
            ? Math.max(0, Math.round((clockOut.getTime() - scheduledEnd.getTime()) / 60000))
            : 0;
          const workedMinutes =
            clockIn && clockOut
              ? Math.max(0, Math.round((clockOut.getTime() - clockIn.getTime()) / 60000))
              : null;
          const scheduledMinutes = Math.max(
            0,
            Math.round((scheduledEnd.getTime() - scheduledStart.getTime()) / 60000)
          );

          const user = a.user_id && typeof a.user_id === 'object' ? a.user_id : null;
          const userId = user ? user._id : a.user_id;
          const recorderName = (r) => (r && typeof r === 'object' && r.name ? r.name : null);
          // Only the today view offers Start/End, so only it needs to know which rows can't.
          const coveredByBackground =
            todayView && isOneToOne(shift) && userId ? await isCoveredByBackground(shift, userId) : false;

          logs.push({
            shift_id: shift._id,
            user_id: userId,
            user_name: user ? user.name : 'Unknown',
            user_email: user ? user.email : null,
            user_role: user ? user.role : null,
            home_name:
              shift.home_id && typeof shift.home_id === 'object' ? shift.home_id.name : null,
            service_name:
              shift.service_id && typeof shift.service_id === 'object'
                ? shift.service_id.name
                : null,
            date: shift.date,
            start_time: shift.start_time,
            end_time: shift.end_time,
            shift_type: shift.shift_type,
            scheduled_start: scheduledStart.toISOString(),
            scheduled_end: scheduledEnd.toISOString(),
            scheduled_minutes: scheduledMinutes,
            attendance_status: attendanceStatus,
            clock_in_time: clockIn ? clockIn.toISOString() : null,
            clock_out_time: clockOut ? clockOut.toISOString() : null,
            worked_minutes: workedMinutes,
            minutes_late: minutesLate,
            minutes_over: minutesOver,
            is_late: minutesLate >= LATE_ARRIVAL_MINUTES,
            awaiting_approval: Shift.isAwaitingApproval(a),
            covered_by_background: coveredByBackground,
            clock_in_recorded_by: recorderName(a.clock_in_recorded_by),
            clock_in_recorded_reason: a.clock_in_recorded_reason || null,
            clock_out_recorded_by: recorderName(a.clock_out_recorded_by),
            clock_out_recorded_reason: a.clock_out_recorded_reason || null,
          });
        }
      }

      // The today view reads as a running order: earliest start first.
      if (todayView) logs.sort((x, y) => x.scheduled_start.localeCompare(y.scheduled_start));

      // Summary counts for the dashboard cards.
      const summary = {
        total: logs.length,
        clocked_in: logs.filter((l) => l.attendance_status === 'clocked_in').length,
        clocked_out: logs.filter((l) => l.attendance_status === 'clocked_out').length,
        not_started: logs.filter((l) => l.attendance_status === 'not_started').length,
        missed: logs.filter((l) => l.attendance_status === 'missed').length,
        late: logs.filter((l) => l.is_late).length,
      };

      res.json({ logs, summary });
    } catch (error) {
      console.error('Error fetching attendance logs:', error);
      res.status(500).json({ error: 'Failed to fetch attendance logs' });
    }
  }
);

// Flagged assignments awaiting review, flattened to one row per flagged staff member.
// `field` is the assignment status field (rest_exception_status / hours_cap_exception_status).
async function listFlaggedAssignments(field, status, homeId) {
  const filter = { [`assigned_staff.${field}`]: status };
  if (homeId) filter.home_id = homeId;

  const shifts = await Shift.find(filter)
    .populate('assigned_staff.user_id', 'name email role')
    .populate('service_id', 'name')
    .sort({ date: 1, start_time: 1 });

  const rows = [];
  for (const shift of shifts) {
    for (const a of shift.assigned_staff) {
      if (a[field] !== status) continue;
      rows.push({
        shift_id: shift._id,
        user: a.user_id,
        date: shift.date,
        start_time: shift.start_time,
        end_time: shift.end_time,
        shift_type: shift.shift_type,
        home_id: shift.home_id,
        service: shift.service_id,
        [field]: a[field],
        ...(field === 'hours_cap_exception_status' ? { projected_weekly_hours: a.hours_cap_exception_hours } : {}),
        assigned_at: a.assigned_at
      });
    }
  }
  return rows;
}

// List rest-exception assignments for admin review. Defaults to pending. Registered before
// `/:id` so the literal path is matched first.
router.get('/rest-exceptions', requireRole(['admin', 'key_worker']), requireAccess('rota', 'view'), async (req, res) => {
  try {
    res.json(await listFlaggedAssignments('rest_exception_status', req.query.status || 'pending', req.query.home_id));
  } catch (error) {
    console.error('Error listing rest exceptions:', error);
    res.status(500).json({ error: 'Failed to fetch rest exceptions' });
  }
});

// Only the cap approver roles (SolverSettings.manual_assign_cap, default admin) review
// full-time weekly-cap requests.
async function requireCapApprover(req, res, next) {
  try {
    const { manual_assign_cap } = await SolverSettings.getSettings();
    if (!manual_assign_cap.approver_roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Only ' + manual_assign_cap.approver_roles.join(' or ') + ' can review weekly hours requests' });
    }
    next();
  } catch (error) {
    console.error('Error checking hours-cap approver:', error);
    res.status(500).json({ error: 'Failed to check permissions' });
  }
}

// List full-time weekly-cap requests (self-selected shifts over the cap). Defaults to pending.
router.get('/hours-cap-exceptions', requireCapApprover, async (req, res) => {
  try {
    res.json(await listFlaggedAssignments('hours_cap_exception_status', req.query.status || 'pending', req.query.home_id));
  } catch (error) {
    console.error('Error listing hours-cap exceptions:', error);
    res.status(500).json({ error: 'Failed to fetch weekly hours requests' });
  }
});

// Get shift by ID
router.get('/:id', async (req, res) => {
  try {
    const shift = await Shift.findById(req.params.id)
      .populate('service_id', 'name')
      .populate('service_user_id', 'name');
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    const isAssigned = (shift.assigned_staff || []).some(a => String(a.user_id) === req.user._id.toString());
    if (!isAssigned && keyWorkerOutOfScope(req.user, 'rota', shift.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }
    res.json(wantsDrafts(req) ? shift : stripDraftAssignments(shift));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch shift' });
  }
});

// Who the viewer takes this shift over from and hands it over to (My Schedule).
// Open to staff assigned to the shift, and to rota viewers within their home scope.
router.get('/:id/handover', async (req, res) => {
  try {
    const shift = await Shift.findById(req.params.id);
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    const viewerId = req.user._id.toString();
    const isAssigned = (shift.assigned_staff || []).some(
      a => String(a.user_id) === viewerId && isLiveAssignment(a) && a.status !== 'declined'
    );
    const canViewRota = hasAccess(req.user, 'rota', 'view') && !keyWorkerOutOfScope(req.user, 'rota', shift.home_id);
    if (!isAssigned && !canViewRota) {
      return res.status(403).json({ error: 'You can only view handovers for your own shifts' });
    }
    res.json(await getShiftHandover(shift, viewerId));
  } catch (error) {
    console.error('Error fetching shift handover:', error);
    res.status(500).json({ error: 'Failed to fetch shift handover' });
  }
});

// Fields a client may set on create/update. Everything else (assigned_staff, attendance)
// is managed by dedicated endpoints.
const EDITABLE_SHIFT_FIELDS = [
  'home_id',
  'service_id',
  'service_user_id',
  'rota',
  'service_user_ids',
  'date',
  'start_time',
  'end_time',
  'shift_type',
  'required_staff_count',
  'is_urgent',
  'notes',
  'is_active',
];

function pickShiftFields(body) {
  const data = {};
  for (const key of EDITABLE_SHIFT_FIELDS) {
    if (body[key] !== undefined) data[key] = body[key];
  }
  // An empty picker value means "no service user"; a populated object sends its id.
  if (data.service_user_id === '') data.service_user_id = null;
  if (data.service_user_id && typeof data.service_user_id === 'object') {
    data.service_user_id = data.service_user_id._id || data.service_user_id.id || null;
  }
  if (data.rota !== undefined && data.rota !== 'key_worker') data.rota = 'staff';
  if (Array.isArray(data.service_user_ids)) {
    data.service_user_ids = data.service_user_ids
      .map((su) => (su && typeof su === 'object' ? su._id || su.id : su))
      .filter(Boolean);
  }
  return data;
}

// Key worker rota shifts are admin-managed; their optional service users must live at the
// shift's home. Returns { status, error, details } to send, or null when valid.
async function checkKeyWorkerRotaRules(req, merged, existing) {
  const touches = isKeyWorkerShift(merged) || (existing && isKeyWorkerShift(existing));
  if (!touches) return null;
  if (req.user.role !== 'admin') {
    return { status: 403, error: 'Only admins can manage the key worker rota' };
  }
  if (!isKeyWorkerShift(merged)) return null;
  if (isOneToOne(merged.shift_type)) {
    return { status: 400, error: 'Validation failed', details: ['A key worker shift cannot be a 1-to-1 shift'] };
  }
  const ids = merged.service_user_ids || [];
  if (ids.length) {
    const count = await ServiceUser.countDocuments({ _id: { $in: ids }, home_id: merged.home_id, is_active: { $ne: false } });
    if (count !== new Set(ids.map(String)).size) {
      return { status: 400, error: 'Validation failed', details: ["Every service user must be active and belong to this shift's home"] };
    }
  }
  return null;
}

// Validate 1-to-1 rules for the merged (existing + incoming) shift data. Returns an
// { status, error, details } object to send, or null when valid.
async function checkOneToOneRules(req, merged, existing) {
  const touchesOneToOne = isOneToOne(merged.shift_type) || (existing && isOneToOne(existing));
  if (!touchesOneToOne) return null;
  if (!hasAccess(req.user, 'rota')) {
    return { status: 403, error: 'You do not have access to create or edit 1-to-1 shifts' };
  }
  if (!isOneToOne(merged.shift_type)) return null;
  if (!merged.service_user_id) {
    return { status: 400, error: 'Validation failed', details: ['A 1-to-1 shift must be linked to a service user'] };
  }
  const serviceUser = await ServiceUser.findById(merged.service_user_id).select('home_id is_active');
  if (!serviceUser || serviceUser.is_active === false) {
    return { status: 400, error: 'Validation failed', details: ['Service user not found or inactive'] };
  }
  if (String(serviceUser.home_id) !== String(merged.home_id)) {
    return { status: 400, error: 'Validation failed', details: ["The service user does not belong to this shift's home"] };
  }
  return null;
}

function sendShiftSaveError(res, error, fallback) {
  if (error.name === 'ValidationError') {
    const validationErrors = Object.values(error.errors).map(err => err.message);
    return res.status(400).json({ error: 'Validation failed', details: validationErrors });
  }
  if (error.name === 'CastError') {
    return res.status(400).json({ error: 'Invalid data format', details: error.message });
  }
  return res.status(400).json({ error: fallback });
}

// Create new shift
router.post('/', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), async (req, res) => {
  try {
    const data = pickShiftFields(req.body);
    if (keyWorkerOutOfScope(req.user, 'rota', data.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }
    if ((isOneToOne(data.shift_type) || isKeyWorkerShift(data)) && data.required_staff_count === undefined) {
      data.required_staff_count = 1;
    }

    // Validate that the service exists
    const Service = require('../models/Service');
    const service = await Service.findById(data.service_id);
    if (!service) {
      return res.status(400).json({ 
        error: 'Service not found', 
        details: ['The specified service does not exist'] 
      });
    }

    const ruleError = await checkKeyWorkerRotaRules(req, data, null) || await checkOneToOneRules(req, data, null);
    if (ruleError) {
      const { status, ...body } = ruleError;
      return res.status(status).json(body);
    }

    // Background shifts at the same home may overlap (e.g. 08:00-20:00 alongside
    // 10:00-18:00); staff double-booking is checked when staff are assigned.

    const shift = new Shift(data);
    await shift.save();
    res.status(201).json(shift);
  } catch (error) {
    console.error('❌ Error creating shift:', error);
    sendShiftSaveError(res, error, 'Failed to create shift');
  }
});

// Update shift
router.put('/:id', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), checkShiftHome, async (req, res) => {
  try {
    const shift = await Shift.findById(req.params.id);
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    const data = pickShiftFields(req.body);
    if (data.home_id && keyWorkerOutOfScope(req.user, 'rota', data.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }
    delete data.rota; // a shift stays on the rota it was created on
    const merged = { ...shift.toObject(), ...data };

    const ruleError = await checkKeyWorkerRotaRules(req, merged, shift) || await checkOneToOneRules(req, merged, shift);
    if (ruleError) {
      const { status, ...body } = ruleError;
      return res.status(status).json(body);
    }
    // Leaving the 1-to-1 type drops the service-user link.
    if (!isOneToOne(merged.shift_type)) data.service_user_id = null;

    const before = shift.toObject();
    shift.set(data);
    await shift.save();
    queueShiftEdited(req.user._id, before, shift);
    res.json(shift);
  } catch (error) {
    console.error('❌ Error updating shift:', error);
    sendShiftSaveError(res, error, 'Failed to update shift');
  }
});

// Delete shift
router.delete('/:id', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), checkShiftHome, async (req, res) => {
  try {
    const existing = await Shift.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    if (isOneToOne(existing) && !hasAccess(req.user, 'rota')) {
      return res.status(403).json({ error: 'You do not have access to delete 1-to-1 shifts' });
    }
    if (isKeyWorkerShift(existing) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can manage the key worker rota' });
    }
    await Shift.findByIdAndDelete(req.params.id);
    queueForAssignees(req.user._id, [existing], 'cancelled');
    res.json({ message: 'Shift deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete shift' });
  }
});

/**
 * Decide what assigning `userId` to `shift` would do, without changing anything. Shared by
 * the assign route and the self-select preview so both apply exactly the same rules.
 * Returns `{ error: { status, body } }` when it is refused, otherwise the review flags:
 * `{ restExceptionPending, capExceptionStatus, capExceptionHours, pendingReasons }`.
 *
 * Admins may override any rule (time-off / unavailability / >24h day / rest / weekly cap) after confirming;
 * the cap approver roles (SolverSettings.manual_assign_cap, default admin) may confirm the
 * weekly cap. Staff selecting a shift for themselves that only breaks the rest rule and/or
 * the weekly cap get it held for them, pending review. Overlap is never overridable.
 */
async function evaluateAssignment({ shift, userId, currentUser, override, capPolicy, plannedShifts = [] }) {
  const isSelfAssign = currentUser._id.toString() === userId;
  const isCapApprover = capPolicy.approver_roles.includes(currentUser.role);
  const canOverrideType = (type) =>
    currentUser.role === 'admin' || (type === CAP_CONFLICT && isCapApprover);

  const SchedulingConflictService = require('../services/schedulingConflictService');
  const conflictCheck = await SchedulingConflictService.checkShiftAssignmentConflict(
    userId,
    shift.date,
    shift.start_time,
    shift.end_time,
    {
      shiftType: shift.shift_type,
      shiftId: shift._id,
      homeId: shift.home_id,
      rota: shift.rota,
      plannedShifts
    }
  );

  const decision = { restExceptionPending: false, capExceptionStatus: 'none', capExceptionHours: null, pendingReasons: [] };

  if (conflictCheck.hasConflict) {
    const friendlyFor = (check) => {
      switch (check.conflictType) {
        case 'time_off':
          return `Cannot assign staff member to shift on ${check.conflicts[0]?.start_date || 'this date'} - they have approved time off`;
        case 'unavailable':
          return `Cannot assign staff member - ${check.message.charAt(0).toLowerCase()}${check.message.slice(1)}`;
        case 'overlapping_shift':
          return `Cannot assign staff member - they already have overlapping shifts on ${check.conflicts[0]?.date || 'this date'}`;
        case 'max_hours_exceeded':
          return `Cannot assign staff member - this would exceed maximum daily hours (${check.message})`;
        default:
          return check.message;
      }
    };

    // Same-time double-booking is a hard block for everyone (never overridable).
    if (conflictCheck.conflictType === 'overlapping_shift') {
      const msg = friendlyFor(conflictCheck);
      return {
        error: {
          status: 409,
          body: { error: 'Scheduling conflict detected', conflict: conflictCheck, overridable: false, message: msg, userFriendlyMessage: msg }
        }
      };
    }

    const overridableConflicts = conflictCheck.overridableConflicts || [];
    const conflictTypes = overridableConflicts.map((c) => c.conflictType);
    const canOverrideAll = conflictTypes.length > 0 && conflictTypes.every(canOverrideType);
    const reviewable = conflictTypes.length > 0 && conflictTypes.every((t) => SELF_SELECT_REVIEWABLE.has(t));
    const capConflict = overridableConflicts.find((c) => c.conflictType === CAP_CONFLICT);
    const capHours = capConflict?.details?.projected_weekly_hours ?? null;

    if (override && canOverrideAll) {
      // Confirmed by an approver: record that the cap was knowingly exceeded.
      if (capConflict) {
        decision.capExceptionStatus = 'confirmed';
        decision.capExceptionHours = capHours;
      }
    } else if (isSelfAssign && !canOverrideAll && reviewable) {
      decision.restExceptionPending = conflictTypes.includes('insufficient_rest');
      if (capConflict) {
        decision.capExceptionStatus = 'pending';
        decision.capExceptionHours = capHours;
      }
      decision.pendingReasons = overridableConflicts.map((c) => c.message);
    } else {
      const msg = friendlyFor(conflictCheck);
      return {
        error: {
          status: 409,
          body: {
            error: 'Scheduling conflict detected',
            conflict: conflictCheck,
            overridable: canOverrideAll,
            overridableConflicts,
            message: msg,
            userFriendlyMessage: msg
          }
        }
      };
    }
  }

  if (shift.assigned_staff.length >= shift.required_staff_count) {
    // Name who holds the places: a draft one is hidden from staff-facing views, so without
    // this the shift can look empty while still being full.
    const holders = await User.find({ _id: { $in: shift.assigned_staff.map((a) => a.user_id) } }).select('name').lean();
    const nameOf = (id) => holders.find((u) => u._id.toString() === id.toString())?.name || 'a removed staff member';
    const held = shift.assigned_staff
      .map((a) => `${nameOf(a.user_id)}${isDraftAssignment(a) ? ' (unpublished draft)' : ''}`)
      .join(', ');
    return {
      error: {
        status: 400,
        body: {
          error: 'Shift is already fully staffed',
          message: `This shift requires ${shift.required_staff_count} staff and already has ${shift.assigned_staff.length} assigned: ${held}`
        }
      }
    };
  }

  if (shift.assigned_staff.some((assignment) => assignment.user_id.toString() === userId)) {
    return {
      error: {
        status: 400,
        body: { error: 'Staff member already assigned', message: 'This staff member is already assigned to this shift' }
      }
    };
  }

  return decision;
}

// Preview selecting shifts for yourself: for each shift id, whether it would be assigned
// straight away ('ok'), held pending admin approval ('pending', with reasons) or refused
// ('blocked', with the reason). Uses the same rules as POST /:id/assign.
router.post('/assign-preview', async (req, res) => {
  try {
    const ids = Array.isArray(req.body.shift_ids) ? req.body.shift_ids.slice(0, 200) : [];
    const { manual_assign_cap: capPolicy } = await SolverSettings.getSettings();
    const shifts = await Shift.find({ _id: { $in: ids } });
    const userId = req.user._id.toString();

    const results = {};
    for (const shift of shifts) {
      if (isOneToOne(shift) && req.user.role !== 'admin') {
        results[shift._id] = { outcome: 'blocked', message: 'Only admins can assign staff to 1-to-1 shifts' };
        continue;
      }
      if (isKeyWorkerShift(shift)) {
        results[shift._id] = { outcome: 'blocked', message: 'Key worker shifts are assigned by admins on the key worker rota' };
        continue;
      }
      const decision = await evaluateAssignment({ shift, userId, currentUser: req.user, override: false, capPolicy });
      if (decision.error) {
        results[shift._id] = { outcome: 'blocked', message: decision.error.body.message || decision.error.body.error };
      } else if (decision.pendingReasons.length > 0) {
        results[shift._id] = { outcome: 'pending', reasons: decision.pendingReasons };
      } else {
        results[shift._id] = { outcome: 'ok' };
      }
    }
    res.json(results);
  } catch (error) {
    console.error('Error previewing shift selection:', error);
    res.status(500).json({ error: 'Failed to check shifts' });
  }
});

// Assign staff to shift
router.post('/:id/assign', async (req, res) => {
  try {
    const { user_id, note, override } = req.body;
    const shift = await Shift.findById(req.params.id);

    // Check permissions: admins/managers/senior staff can assign anyone, support workers can only assign themselves
    const currentUser = req.user; // This should be set by the authenticateToken middleware
    const allowedRoles = ['admin', 'key_worker', 'senior_staff'];
    const isSelfAssign = currentUser._id.toString() === String(user_id);
    // Admins may override any rule (time-off / unavailability / >24h day / rest / weekly cap) after confirming.
    // Approver roles in SolverSettings.manual_assign_cap (default admin only) may also confirm
    // the full-time weekly cap. Overlap is never overridable.
    const { manual_assign_cap: capPolicy } = await SolverSettings.getSettings();

    if (!allowedRoles.includes(currentUser.role) && !isSelfAssign) {
      return res.status(403).json({
        error: 'Insufficient permissions. You can only assign yourself to shifts.',
        message: 'Support workers can only select shifts for themselves'
      });
    }

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    // Key workers assign through the rota (full access, within scope), or select shifts for
    // themselves if Shift Selection is on for them.
    if (currentUser.role === 'key_worker') {
      const viaRota = hasAccess(currentUser, 'rota') && canReachHome(currentUser, 'rota', shift.home_id);
      const viaSelection = isSelfAssign && hasAccess(currentUser, 'shift_selection', 'visible');
      if (!viaRota && !viaSelection) {
        const denied = 'Your access level does not allow assigning staff to this shift';
        return res.status(403).json({ error: denied, message: denied });
      }
    }

    // 1-to-1 shifts are assigned through the rota only (no self-selection).
    if (isOneToOne(shift) && !hasAccess(currentUser, 'rota')) {
      const denied = 'You do not have access to assign staff to 1-to-1 shifts';
      return res.status(403).json({ error: denied, message: denied });
    }

    // Key worker rota: admins only, and only key workers can be placed on it.
    if (isKeyWorkerShift(shift)) {
      if (currentUser.role !== 'admin') {
        const denied = 'Only admins can manage the key worker rota';
        return res.status(403).json({ error: denied, message: denied });
      }
      const assignee = await User.findById(user_id).select('role');
      if (!assignee || assignee.role !== 'key_worker') {
        const msg = 'Only key workers can be assigned to key worker shifts';
        return res.status(400).json({ error: msg, message: msg });
      }
    }

    const decision = await evaluateAssignment({ shift, userId: String(user_id), currentUser, override, capPolicy });
    if (decision.error) {
      return res.status(decision.error.status).json(decision.error.body);
    }
    const { restExceptionPending, capExceptionStatus, capExceptionHours } = decision;

    // Rota edits in a week that is still a draft join the draft; staff selecting a shift
    // for themselves (Shift Selection) always get a live assignment.
    const draft = hasAccess(currentUser, 'rota') ? await draftContextForShift(shift) : null;

    shift.assignStaff(user_id, note, {
      rest_exception_status: restExceptionPending ? 'pending' : 'none',
      hours_cap_exception_status: capExceptionStatus,
      hours_cap_exception_hours: capExceptionHours,
      ...draft
    });
    await shift.save();

    const capPending = capExceptionStatus === 'pending';
    if (capPending || restExceptionPending) {
      const staffUser = await User.findById(user_id).select('name email role');
      notifyAdminsShiftReview(shift, staffUser, {
        cap: capPending ? { projectedHours: capExceptionHours, capHours: capPolicy.fulltime_hours } : null,
        rest: restExceptionPending,
      }).catch((error) => console.error('Failed to notify admins of shift held for review:', error));
    }
    if (!draft) queueShiftChanges(currentUser._id, [{ userId: user_id, shift, kind: 'assigned' }]);

    const payload = shift.toObject({ virtuals: true });
    payload.rest_exception_pending = restExceptionPending;
    payload.hours_cap_exception_pending = capExceptionStatus === 'pending';
    if (isOneToOne(shift)) {
      payload.covered_by_background = await isCoveredByBackground(shift, user_id);
    }
    res.json(payload);
  } catch (error) {
    console.error('Error assigning staff to shift:', error);
    
    if (error.name === 'ValidationError') {
      res.status(400).json({ 
        error: 'Validation failed', 
        details: Object.values(error.errors).map(err => err.message)
      });
    } else if (error.name === 'CastError') {
      res.status(400).json({ 
        error: 'Invalid data format', 
        details: error.message 
      });
    } else {
      res.status(500).json({ 
        error: 'Internal server error',
        message: 'An unexpected error occurred while assigning staff'
      });
    }
  }
});

const shiftMatchKey = (shift) => [
  shift.date,
  shift.start_time,
  shift.end_time,
  shift.shift_type,
  shift.service_id,
  shift.service_user_id || '',
].join('|');

// How far apart the two weeks of a copy may be, in either direction.
const MAX_COPY_WEEKS = 5;

const parseMonday = (value) => {
  const day = moment.utc(typeof value === 'string' ? value : '', 'YYYY-MM-DD', true);
  return day.isValid() && day.isoWeekday() === 1 ? day : null;
};

const overrideKey = (shiftId, userId, targetWeek) => `${shiftId}|${userId}|${targetWeek}`;

// `overrides` as a Map of shift|user|target week -> the conflict types approved, or null if
// malformed. `defaultTarget` is used where an entry names no target week.
function parseCopyOverrides(overrides, defaultTarget = null) {
  if (overrides === undefined || overrides === null) return new Map();
  if (!Array.isArray(overrides)) return null;
  const approved = new Map();
  for (const entry of overrides) {
    const targetWeek = (entry && entry.target_week_start) || defaultTarget;
    const wellFormed = entry
      && typeof targetWeek === 'string'
      && typeof entry.source_shift_id === 'string'
      && typeof entry.user_id === 'string'
      && Array.isArray(entry.conflict_types)
      && entry.conflict_types.every((type) => typeof type === 'string');
    if (!wellFormed) return null;
    approved.set(overrideKey(entry.source_shift_id, entry.user_id, targetWeek), new Set(entry.conflict_types));
  }
  return approved;
}

// Read a copy's source week and target weeks (earliest first), or { error } to send as a 400.
function parseCopyWeeks(weekStart, targetWeekStarts) {
  const monday = parseMonday(weekStart);
  if (!monday) return { error: 'week_start must be a Monday in YYYY-MM-DD format' };
  const targets = targetWeekStarts.map((value) => (value === undefined ? monday.clone().add(7, 'days') : parseMonday(value)));
  if (targets.some((target) => !target)) {
    return { error: 'target_week_start must be a Monday in YYYY-MM-DD format' };
  }
  const offsets = targets.map((target) => target.diff(monday, 'days'));
  if (offsets.includes(0)) return { error: 'A week cannot be copied to itself' };
  if (offsets.some((offset) => Math.abs(offset) > MAX_COPY_WEEKS * 7)) {
    return { error: `Weeks can only be copied up to ${MAX_COPY_WEEKS} weeks ahead or behind` };
  }
  if (new Set(offsets).size !== offsets.length) return { error: 'Each target week can only be listed once' };
  return { monday, targets: targets.sort((a, b) => a - b) };
}

// Copy a home's Mon–Sun week of shifts and their staff to another week. A shift already in that
// week with the same details is filled rather than doubled, so re-running is safe. Staff are
// re-checked against the target week's rules: anyone who fails stays off the copy and is reported,
// unless `overrides` approves every rule they break and the requester may waive them. Past
// approvals, flags and attendance are not carried over. With `preview` nothing is saved and nobody
// is notified; `plannedByUser` then holds what each person would already have been given, and is
// shared between target weeks so clashes between them are found.
async function copyWeek(req, { homeId, monday, targetMonday, includeUnassigned, preview, overrides, plannedByUser }) {
  const dayOffset = targetMonday.diff(monday, 'days');
  const targetDate = (date) => moment.utc(date, 'YYYY-MM-DD').add(dayOffset, 'days').format('YYYY-MM-DD');
  const weekDates = (start) => ({ $gte: start.format('YYYY-MM-DD'), $lte: start.clone().add(6, 'days').format('YYYY-MM-DD') });
  const isAllocated = (a) => a.status !== 'declined';
  const hasStaff = (shift) => shift.assigned_staff.some(isAllocated);

  const [sourceShifts, existingShifts] = await Promise.all([
    Shift.find({ home_id: homeId, is_active: true, date: weekDates(monday), ...STAFF_ROTA_FILTER }),
    Shift.find({ home_id: homeId, is_active: true, date: weekDates(targetMonday), ...STAFF_ROTA_FILTER }),
  ]);
  // Background shifts go first: a copied 1-to-1 is judged against its staff member's background
  // shift. Staffed ones then go before unstaffed, so they get first pick of a matching shift.
  const toCopy = sourceShifts
    .filter((shift) => includeUnassigned || hasStaff(shift))
    .sort((a, b) => isOneToOne(a) - isOneToOne(b)
      || hasStaff(b) - hasStaff(a)
      || `${a.date} ${a.start_time}`.localeCompare(`${b.date} ${b.start_time}`));

  const staffIds = toCopy.flatMap((shift) => shift.assigned_staff.map((a) => a.user_id));
  const staff = await User.find({ _id: { $in: staffIds } }).select('name is_active').lean();
  const staffById = new Map(staff.map((member) => [String(member._id), member]));

  // Each existing shift can stand in for only one source shift (identical shifts can coexist).
  const unmatched = new Map();
  for (const shift of existingShifts) {
    const key = shiftMatchKey(shift);
    unmatched.set(key, [...(unmatched.get(key) || []), shift]);
  }

  const { manual_assign_cap: capPolicy } = await SolverSettings.getSettings();
  const now = new Date();
  const result = {
    preview,
    source_week_start: monday.format('YYYY-MM-DD'),
    target_week_start: targetMonday.format('YYYY-MM-DD'),
    source_shifts: toCopy.length,
    target_existing_shifts: existingShifts.length,
    shifts_created: 0,
    shifts_updated: 0,
    assignments_copied: 0,
    assignments_overridden: 0,
    draft_assignments: 0,
    skipped: [],
  };

  for (const source of toCopy) {
    const sourceId = String(source._id);
    const fields = {
      home_id: source.home_id,
      service_id: source.service_id,
      service_user_id: source.service_user_id,
      date: targetDate(source.date),
      start_time: source.start_time,
      end_time: source.end_time,
      shift_type: source.shift_type,
      required_staff_count: source.required_staff_count,
      notes: source.notes,
    };
    const skip = (reason, { userId = null, staffName = null, messages = [reason], conflictTypes = [], overridable = false } = {}) =>
      result.skipped.push({
        source_shift_id: sourceId,
        target_week_start: result.target_week_start,
        user_id: userId,
        date: fields.date,
        start_time: fields.start_time,
        end_time: fields.end_time,
        shift_type: fields.shift_type,
        staff_name: staffName,
        reason,
        messages,
        conflict_types: conflictTypes,
        overridable,
      });

    // The scheduler would immediately mark these missed, so a past or part-gone week keeps
    // only what's ahead.
    if (shiftStartDate(fields) < now) {
      skip('This shift has already started');
      continue;
    }
    const ruleError = await checkOneToOneRules(req, fields, null);
    if (ruleError) {
      skip((ruleError.details && ruleError.details[0]) || ruleError.error);
      continue;
    }

    const target = (unmatched.get(shiftMatchKey(fields)) || []).shift() || new Shift(fields);
    const isNew = target.isNew;
    const added = [];
    // Copies are drafts when the target week is still a draft, or when the copied assignment was.
    const targetDraft = await draftContextForShift(fields)
      || (preview && result.draft_assignments > 0 ? { is_draft: true, draft_timetable_id: null } : null);
    for (const assignment of source.assigned_staff.filter(isAllocated)) {
      const userId = String(assignment.user_id);
      const member = staffById.get(userId);
      if (!member || !member.is_active) {
        skip('No longer an active staff member', { userId, staffName: member ? member.name : 'Unknown' });
        continue;
      }
      if (target.assigned_staff.some((a) => String(a.user_id) === userId)) continue;

      const evaluate = (override) => evaluateAssignment({
        shift: target, userId, currentUser: req.user, override, capPolicy, plannedShifts: plannedByUser.get(userId),
      });
      let decision = await evaluate(false);
      let overridden = false;
      const refusal = decision.error && decision.error.body;
      const broken = (refusal && refusal.overridableConflicts) || [];
      const approvedTypes = overrides.get(overrideKey(sourceId, userId, result.target_week_start));
      // Only rules the approver was shown are waived; a new one that has appeared since still blocks.
      if (refusal && refusal.overridable && approvedTypes && broken.every((c) => approvedTypes.has(c.conflictType))) {
        decision = await evaluate(true);
        overridden = !decision.error;
      }
      if (decision.error) {
        const { body } = decision.error;
        skip(body.message || body.error, {
          userId,
          staffName: member.name,
          messages: broken.length > 1 ? broken.map((c) => c.message) : undefined,
          conflictTypes: broken.length > 0
            ? broken.map((c) => c.conflictType)
            : [body.conflict && body.conflict.conflictType].filter(Boolean),
          overridable: !!body.overridable,
        });
      } else if (decision.pendingReasons.length > 0) {
        skip(decision.pendingReasons.join('; '), { userId, staffName: member.name, messages: decision.pendingReasons });
      } else {
        const draft = targetDraft || (isDraftAssignment(assignment) ? { is_draft: true, draft_timetable_id: null } : null);
        target.assignStaff(userId, assignment.note, {
          hours_cap_exception_status: decision.capExceptionStatus,
          hours_cap_exception_hours: decision.capExceptionHours,
          ...draft,
        });
        added.push({ userId, draft: !!draft, overridden });
      }
    }

    if (isNew || added.length > 0) {
      try {
        if (preview) await target.validate();
        else await target.save();
      } catch (error) {
        if (error.name !== 'ValidationError') throw error;
        skip(Object.values(error.errors).map((err) => err.message).join('; '));
        continue;
      }
      if (isNew) result.shifts_created += 1;
      else result.shifts_updated += 1;
      result.assignments_copied += added.length;
      result.assignments_overridden += added.filter((a) => a.overridden).length;
      result.draft_assignments += added.filter((a) => a.draft).length;
      if (preview) {
        for (const { userId } of added) {
          plannedByUser.set(userId, [...(plannedByUser.get(userId) || []), target]);
        }
      } else {
        queueShiftChanges(
          req.user._id,
          added.filter((a) => !a.draft).map(({ userId }) => ({ userId, shift: target, kind: 'assigned' }))
        );
      }
    }
  }
  return result;
}

const sendCopyError = (req, res, error) => {
  console.error('Error duplicating week:', error);
  res.status(500).json({
    error: req.body.preview === true
      ? 'Failed to check for conflicts. Nothing was copied.'
      : 'Failed to copy this week. Anything already copied was kept, so it is safe to try again.',
  });
};

// Validate a copy request, run it for each target week and return the per-week results, or send
// the error and return null.
async function runCopy(req, res, targetWeekStarts, defaultToOnlyTarget) {
  const { home_id: homeId, week_start: weekStart } = req.body;
  if (typeof homeId !== 'string' || !mongoose.Types.ObjectId.isValid(homeId)) {
    res.status(400).json({ error: 'Valid home_id is required' });
    return null;
  }
  const { error, monday, targets } = parseCopyWeeks(weekStart, targetWeekStarts);
  if (error) {
    res.status(400).json({ error });
    return null;
  }
  const overrides = parseCopyOverrides(req.body.overrides, defaultToOnlyTarget ? targets[0].format('YYYY-MM-DD') : null);
  if (!overrides) {
    res.status(400).json({ error: 'overrides must list source_shift_id, user_id, target_week_start and conflict_types' });
    return null;
  }
  if (keyWorkerOutOfScope(req.user, 'rota', homeId)) {
    res.status(403).json(OUT_OF_SCOPE);
    return null;
  }
  const plannedByUser = new Map();
  const results = [];
  // One at a time, earliest first: each week is checked against what the previous ones gave people.
  for (const targetMonday of targets) {
    results.push(await copyWeek(req, {
      homeId,
      monday,
      targetMonday,
      includeUnassigned: req.body.include_unassigned === true,
      preview: req.body.preview === true,
      overrides,
      plannedByUser,
    }));
  }
  return results;
}

// Copy a week to one other week up to MAX_COPY_WEEKS either side (the following week by default).
router.post('/duplicate-week', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), async (req, res) => {
  try {
    const results = await runCopy(req, res, [req.body.target_week_start], true);
    if (results) res.json(results[0]);
  } catch (error) {
    sendCopyError(req, res, error);
  }
});

// Copy a week to several weeks at once: `target_week_starts`, with a result for each.
router.post('/copy-weeks', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), async (req, res) => {
  try {
    const { target_week_starts: targets } = req.body;
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_COPY_WEEKS * 2
      || targets.some((target) => typeof target !== 'string')) {
      return res.status(400).json({ error: `target_week_starts must list 1 to ${MAX_COPY_WEEKS * 2} weeks` });
    }
    const weeks = await runCopy(req, res, targets, false);
    if (weeks) res.json({ preview: req.body.preview === true, source_week_start: req.body.week_start, weeks });
  } catch (error) {
    sendCopyError(req, res, error);
  }
});

// Publish a home's Mon–Sun week of Rota Editor drafts: the assignments go live and staff are
// notified once each. Drafts belonging to a timetable are published with that timetable.
router.post('/publish-drafts', requireRole(['admin']), async (req, res) => {
  try {
    const { home_id: homeId, week_start: weekStart } = req.body;
    if (typeof homeId !== 'string' || !mongoose.Types.ObjectId.isValid(homeId)) {
      return res.status(400).json({ error: 'Valid home_id is required' });
    }
    const monday = moment.utc(typeof weekStart === 'string' ? weekStart : '', 'YYYY-MM-DD', true);
    if (!monday.isValid() || monday.isoWeekday() !== 1) {
      return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format' });
    }
    const { start, end } = isoWeekRange(monday.format('YYYY-MM-DD'));
    const weekFilter = { home_id: homeId, date: { $gte: start, $lte: end }, ...STAFF_ROTA_FILTER };

    const published = await publishDraftAssignments(weekFilter, { 'a.draft_timetable_id': null }, req.user._id);
    const timetable = await findUnpublishedTimetable([homeId], start, end);
    const timetableDrafts = timetable
      ? await Shift.exists({ ...weekFilter, 'assigned_staff.draft_timetable_id': timetable._id })
      : null;

    if (published === 0 && timetableDrafts) {
      return res.status(409).json({
        error: `These drafts belong to the timetable "${timetable.name}". Publish it from Timetables.`,
        timetable: { id: timetable._id, name: timetable.name }
      });
    }
    res.json({
      assignments_published: published,
      timetable: timetableDrafts ? { id: timetable._id, name: timetable.name } : null
    });
  } catch (error) {
    console.error('Error publishing draft assignments:', error);
    res.status(500).json({ error: 'Failed to publish drafts' });
  }
});

// Throw away a home's Mon–Sun week of draft assignments (Auto Generate and timetable drafts
// alike). Live assignments are untouched and, as drafts were never announced, nobody is told.
router.post('/discard-drafts', requireRole(['admin', 'key_worker']), requireAccess('rota'), async (req, res) => {
  try {
    const { home_id: homeId, week_start: weekStart } = req.body;
    if (typeof homeId !== 'string' || !mongoose.Types.ObjectId.isValid(homeId)) {
      return res.status(400).json({ error: 'Valid home_id is required' });
    }
    const monday = moment.utc(typeof weekStart === 'string' ? weekStart : '', 'YYYY-MM-DD', true);
    if (!monday.isValid() || monday.isoWeekday() !== 1) {
      return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format' });
    }
    if (keyWorkerOutOfScope(req.user, 'rota', homeId)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }
    const { start, end } = isoWeekRange(monday.format('YYYY-MM-DD'));
    const filter = { home_id: homeId, date: { $gte: start, $lte: end }, 'assigned_staff.is_draft': true, ...STAFF_ROTA_FILTER };

    const shifts = await Shift.find(filter).select('assigned_staff.is_draft').lean();
    const discarded = shifts.reduce((n, s) => n + s.assigned_staff.filter(isDraftAssignment).length, 0);
    if (discarded > 0) {
      await Shift.updateMany(filter, { $pull: { assigned_staff: { is_draft: true } } });
    }
    res.json({ assignments_discarded: discarded });
  } catch (error) {
    console.error('Error discarding draft assignments:', error);
    res.status(500).json({ error: 'Failed to discard drafts' });
  }
});

// Approve a flagged assignment: set `field` to 'confirmed' and keep the staff member on it.
async function confirmFlagged(field, req, res) {
  const shift = await Shift.findById(req.params.id);
  if (!shift) {
    return res.status(404).json({ error: 'Shift not found' });
  }
  const assignment = shift.assigned_staff.find(
    (a) => a.user_id.toString() === String(req.params.userId)
  );
  if (!assignment) {
    return res.status(404).json({ error: 'Staff member is not assigned to this shift' });
  }
  const wasPending = assignment[field] === 'pending';
  assignment[field] = 'confirmed';
  await shift.save();
  if (wasPending && isLiveAssignment(assignment)) {
    queueShiftChanges(req.user._id, [{ userId: assignment.user_id, shift, kind: 'approved' }]);
  }
  res.json(shift);
}

// Reject a flagged assignment: un-assign the staff member.
async function removeFlagged(req, res) {
  const shift = await Shift.findById(req.params.id);
  if (!shift) {
    return res.status(404).json({ error: 'Shift not found' });
  }
  if (isOneToOne(shift) && !hasAccess(req.user, 'rota')) {
    return res.status(403).json({ error: 'You do not have access to unassign staff from 1-to-1 shifts' });
  }
  if (isKeyWorkerShift(shift) && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only admins can manage the key worker rota' });
  }
  const removed = shift.assigned_staff.find((a) => a.user_id.toString() === String(req.params.userId));
  try {
    shift.removeStaff(req.params.userId);
  } catch (error) {
    if (error.message && error.message.includes('not assigned')) {
      return res.status(404).json({ error: error.message });
    }
    throw error;
  }
  await shift.save();
  if (isLiveAssignment(removed)) {
    queueShiftChanges(req.user._id, [{ userId: req.params.userId, shift, kind: 'removed' }]);
  }
  res.json(shift);
}

// Confirm a pending rest-exception: the admin accepts the reduced rest gap and clears the flag.
router.post('/:id/rest-exception/:userId/confirm', requireRole(['admin', 'key_worker']), requireAccess('rota'), checkShiftHome, async (req, res) => {
  try {
    await confirmFlagged('rest_exception_status', req, res);
  } catch (error) {
    console.error('Error confirming rest exception:', error);
    res.status(500).json({ error: 'Failed to confirm rest exception' });
  }
});

// Remove a rest-exception assignment: the admin rejects it and un-assigns the staff member.
router.post('/:id/rest-exception/:userId/remove', requireRole(['admin', 'key_worker']), requireAccess('rota'), checkShiftHome, async (req, res) => {
  try {
    await removeFlagged(req, res);
  } catch (error) {
    console.error('Error removing rest exception:', error);
    res.status(500).json({ error: 'Failed to remove rest exception' });
  }
});

// Approve a weekly-hours request: the staff member keeps the shift above the full-time cap.
router.post('/:id/hours-cap-exception/:userId/confirm', requireCapApprover, async (req, res) => {
  try {
    await confirmFlagged('hours_cap_exception_status', req, res);
  } catch (error) {
    console.error('Error confirming hours-cap exception:', error);
    res.status(500).json({ error: 'Failed to approve weekly hours request' });
  }
});

// Decline a weekly-hours request: un-assign the staff member.
router.post('/:id/hours-cap-exception/:userId/remove', requireCapApprover, async (req, res) => {
  try {
    await removeFlagged(req, res);
  } catch (error) {
    console.error('Error removing hours-cap exception:', error);
    res.status(500).json({ error: 'Failed to decline weekly hours request' });
  }
});

// Clock in to a shift
router.post('/:id/clock-in', async (req, res) => {
  try {
    const target = resolveClockTarget(req);
    if (target.error) {
      return res.status(target.status || 403).json({ error: target.error });
    }

    const shift = await Shift.findById(req.params.id);
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    if (target.onBehalf && !clockScopeReaches(req.user, shift.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }

    const assignment = shift.assigned_staff.find(
      (a) => a.user_id.toString() === target.userId && a.status !== 'declined' && isLiveAssignment(a)
    );
    if (!assignment) {
      return res.status(403).json({
        error: 'Not assigned to this shift',
        message: 'You can only clock in to shifts you are assigned to.'
      });
    }

    if (assignment.clock_in_time) {
      return res.status(400).json({ error: 'Already clocked in to this shift' });
    }

    if (Shift.isAwaitingApproval(assignment)) {
      return res.status(409).json({
        error: 'This shift is awaiting admin approval',
        message: 'You can clock in once an admin approves this shift.',
        pending_approval: true
      });
    }

    // A 1-to-1 inside the staff member's own background shift inherits that shift's
    // attendance, so there is nothing to clock in to.
    if (isOneToOne(shift) && (await isCoveredByBackground(shift, target.userId))) {
      return res.status(409).json({
        error: 'Covered by your background shift — no clock-in needed',
        covered_by_background: true
      });
    }

    // Time-window gate: from EARLY_CLOCK_IN_MINUTES before start up to scheduled end. When
    // someone starts the shift for the staff member, the time they entered is checked instead,
    // so a shift can be started after it ended (e.g. the staff member's phone died).
    const at = target.onBehalf ? target.time : new Date();
    const start = shiftStartDate(shift);
    const end = shiftEndDate(shift);
    const windowOpen = new Date(start.getTime() - EARLY_CLOCK_IN_MINUTES * 60000);
    if (at < windowOpen) {
      return res.status(400).json({
        error: target.onBehalf
          ? `The start time must be no earlier than ${EARLY_CLOCK_IN_MINUTES} minutes before the shift starts`
          : 'Too early to clock in',
        message: `Clock-in opens at ${windowOpen.toISOString()}`
      });
    }
    if (at > end) {
      return res.status(400).json({
        error: target.onBehalf ? 'The start time must be before the shift ends' : 'Shift has already ended',
        message: 'Clock-in is no longer available for this shift.'
      });
    }

    assignment.clock_in_time = at;
    assignment.attendance_status = 'clocked_in';
    if (target.onBehalf) {
      assignment.clock_in_recorded_by = req.user._id;
      assignment.clock_in_recorded_reason = target.reason;
    }
    await shift.save();

    res.json(shift);
    if (target.onBehalf) notifyClockRecorded(shift, target, req.user, 'start');
  } catch (error) {
    console.error('Error clocking in:', error);
    if (error.name === 'CastError') {
      return res.status(400).json({ error: 'Invalid data format', details: error.message });
    }
    res.status(500).json({ error: 'Internal server error', message: 'Failed to clock in' });
  }
});

// Clock out of a shift
router.post('/:id/clock-out', async (req, res) => {
  try {
    const target = resolveClockTarget(req);
    if (target.error) {
      return res.status(target.status || 403).json({ error: target.error });
    }

    const shift = await Shift.findById(req.params.id);
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    if (target.onBehalf && !clockScopeReaches(req.user, shift.home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }

    const assignment = shift.assigned_staff.find(
      (a) => a.user_id.toString() === target.userId && a.status !== 'declined' && isLiveAssignment(a)
    );
    if (!assignment) {
      return res.status(403).json({
        error: 'Not assigned to this shift',
        message: 'You can only clock out of shifts you are assigned to.'
      });
    }

    if (!assignment.clock_in_time) {
      return res.status(400).json({
        error: target.onBehalf ? 'Start the shift before ending it' : 'You must clock in before clocking out'
      });
    }
    if (assignment.clock_out_time) {
      return res.status(400).json({ error: 'Already clocked out of this shift' });
    }

    const at = target.onBehalf ? target.time : new Date();
    if (at <= assignment.clock_in_time) {
      return res.status(400).json({
        error: target.onBehalf ? 'The end time must be after the start time' : 'Clock-out time must be after clock-in time'
      });
    }

    assignment.clock_out_time = at;
    assignment.attendance_status = 'clocked_out';
    if (target.onBehalf) {
      assignment.clock_out_recorded_by = req.user._id;
      assignment.clock_out_recorded_reason = target.reason;
    }
    await shift.save();
    if (target.onBehalf) notifyClockRecorded(shift, target, req.user, 'end');

    // Flag overtime eligibility if clocked out well past scheduled end.
    const scheduledEnd = shiftEndDate(shift);
    const extraMinutes = Math.round((at.getTime() - scheduledEnd.getTime()) / 60000);
    const overtimeEligible = extraMinutes > OVERTIME_ELIGIBLE_MINUTES;

    res.json({
      shift,
      overtime_eligible: overtimeEligible,
      extra_minutes: overtimeEligible ? extraMinutes : 0,
      scheduled_end: scheduledEnd.toISOString(),
    });
  } catch (error) {
    console.error('Error clocking out:', error);
    if (error.name === 'CastError') {
      return res.status(400).json({ error: 'Invalid data format', details: error.message });
    }
    res.status(500).json({ error: 'Internal server error', message: 'Failed to clock out' });
  }
});

// Remove staff from shift
router.delete('/:id/assign/:userId', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota'), checkShiftHome, async (req, res) => {
  try {
    const shift = await Shift.findById(req.params.id);
    
    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }
    
    if (isOneToOne(shift) && !hasAccess(req.user, 'rota')) {
      return res.status(403).json({ error: 'You do not have access to unassign staff from 1-to-1 shifts' });
    }
    if (isKeyWorkerShift(shift) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can manage the key worker rota' });
    }

    const removed = shift.assigned_staff.find((a) => a.user_id.toString() === String(req.params.userId));
    shift.removeStaff(req.params.userId);
    await shift.save();
    if (isLiveAssignment(removed)) {
      queueShiftChanges(req.user._id, [{ userId: req.params.userId, shift, kind: 'removed' }]);
    }
    
    res.json(shift);
  } catch (error) {
    res.status(400).json({ error: 'Failed to remove staff' });
  }
});

// Check for scheduling conflicts
router.get('/conflicts/check', requireRole(['admin', 'key_worker', 'senior_staff']), requireAccess('rota', 'view'), async (req, res) => {
  try {
    const { home_id, start_date, end_date } = req.query;
    
    if (!home_id || home_id === 'null' || home_id === 'undefined') {
      return res.status(400).json({ error: 'Valid home_id is required' });
    }
    if (!mongoose.Types.ObjectId.isValid(home_id)) {
      return res.status(400).json({ error: 'Invalid home_id' });
    }

    if (!home_id || !start_date || !end_date) {
      return res.status(400).json({ 
        error: 'Missing required parameters: home_id, start_date, end_date' 
      });
    }
    if (keyWorkerOutOfScope(req.user, 'rota', home_id)) {
      return res.status(403).json(OUT_OF_SCOPE);
    }

    const SchedulingConflictService = require('../services/schedulingConflictService');
    const conflicts = await SchedulingConflictService.getHomeConflicts(home_id, start_date, end_date);
    
    res.json(conflicts);
  } catch (error) {
    console.error('Error checking scheduling conflicts:', error);
    res.status(500).json({ error: 'Failed to check scheduling conflicts' });
  }
});

module.exports = router;
