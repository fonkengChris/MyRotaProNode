/**
 * Shift handover: who a staff member takes over from, and who they hand over to.
 *
 * The "previous" shift is the one at the same home that ends closest to this shift's
 * start; the "next" shift starts closest to this shift's end. Only ends/starts within
 * HANDOVER_WINDOW_MINUTES count, so a gap in the rota shows "No Staff" rather than
 * someone working hours later. 1-to-1 shifts hand over to/from 1-to-1 shifts for the
 * same service user; background shifts to/from background shifts.
 *
 * Only live (published, not declined) assignments are listed.
 */
const moment = require('moment-timezone');
const Shift = require('../models/Shift');
const { shiftStartDate, shiftEndDate } = require('../utils/shiftTime');
const { isOneToOne } = require('../utils/oneToOne');
const { isKeyWorkerShift } = require('../utils/rotaKind');
const { isLiveAssignment } = require('../utils/draftAssignments');

const HANDOVER_WINDOW_MINUTES = 60;

function sameKind(a, b) {
  if (isKeyWorkerShift(a) || isKeyWorkerShift(b)) return false; // key worker visits have no handover
  if (isOneToOne(a) !== isOneToOne(b)) return false;
  if (!isOneToOne(a)) return true;
  const idOf = v => String(v?._id || v || '');
  return idOf(a.service_user_id) === idOf(b.service_user_id);
}

function staffOf(shifts, viewerId) {
  const seen = new Map();
  for (const shift of shifts) {
    for (const a of shift.assigned_staff || []) {
      if (!isLiveAssignment(a) || a.status === 'declined' || !a.user_id) continue;
      const user = a.user_id;
      const id = String(user._id || user);
      if (seen.has(id)) continue;
      seen.set(id, {
        id,
        name: user.name || 'Unknown',
        phone: user.phone || null,
        is_you: id === String(viewerId),
      });
    }
  }
  return [...seen.values()];
}

function describe(shifts, viewerId) {
  return {
    shifts: shifts.map(s => ({
      id: String(s._id),
      date: s.date,
      start_time: s.start_time,
      end_time: s.end_time,
      shift_type: s.shift_type,
    })),
    staff: staffOf(shifts, viewerId),
  };
}

/** Pick every candidate whose `edge` time is closest to `targetMs` (within the window). */
function closest(candidates, edge, targetMs) {
  const windowMs = HANDOVER_WINDOW_MINUTES * 60000;
  let best = Infinity;
  let picked = [];
  for (const c of candidates) {
    const diff = Math.abs(edge(c) - targetMs);
    if (diff > windowMs) continue;
    if (diff < best) {
      best = diff;
      picked = [c];
    } else if (diff === best) {
      picked.push(c);
    }
  }
  return picked;
}

async function getShiftHandover(shift, viewerId) {
  const startMs = shiftStartDate(shift).getTime();
  const endMs = shiftEndDate(shift).getTime();

  // Overnight shifts reach into the next day; neighbours can sit a day either side.
  const from = moment(shift.date, 'YYYY-MM-DD').subtract(1, 'day').format('YYYY-MM-DD');
  const to = moment(shift.date, 'YYYY-MM-DD').add(1, 'day').format('YYYY-MM-DD');

  const neighbours = (await Shift.find({
    home_id: shift.home_id?._id || shift.home_id,
    date: { $gte: from, $lte: to },
    is_active: { $ne: false },
    _id: { $ne: shift._id },
  }).populate('assigned_staff.user_id', 'name phone'))
    .filter(s => sameKind(s, shift));

  const previous = closest(
    neighbours.filter(s => shiftStartDate(s).getTime() < startMs),
    s => shiftEndDate(s).getTime(),
    startMs
  );
  const next = closest(
    neighbours.filter(s => shiftEndDate(s).getTime() > endMs),
    s => shiftStartDate(s).getTime(),
    endMs
  );

  return {
    previous: describe(previous, viewerId),
    next: describe(next, viewerId),
  };
}

module.exports = { getShiftHandover, HANDOVER_WINDOW_MINUTES };
