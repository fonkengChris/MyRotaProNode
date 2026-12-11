/**
 * Staff rota vs key worker rota.
 *
 * Every Shift belongs to one rota (`Shift.rota`). 'staff' is the regular home rota and is the
 * default; legacy documents without the field count as staff. 'key_worker' shifts are key
 * workers' visits to homes. They are real shifts for the key worker (attendance, payroll, rest,
 * overlap, hours caps, leave clashes, notifications) but are kept out of everything about a
 * home's staffing: coverage/understaffing, the solver, weekly-schedule generation, copy-week,
 * timetables, week analysis, self-selection and swaps.
 */
const KEY_WORKER_ROTA = 'key_worker';
const STAFF_ROTA = 'staff';

function isKeyWorkerShift(shift) {
  return !!shift && shift.rota === KEY_WORKER_ROTA;
}

/**
 * Key workers may work in every home: they can be placed on (or select) shifts at any home,
 * not only the homes on their profile. Their home *access* (what they can see/manage) is
 * unchanged and still follows KeyWorkerAccessSettings / getUserHomeIds.
 */
function worksInAllHomes(user) {
  return !!user && user.role === 'key_worker';
}

/** Mongo filter fragments; spread into a query (`{ ...STAFF_ROTA_FILTER, ... }`). */
const STAFF_ROTA_FILTER = Object.freeze({ rota: { $ne: KEY_WORKER_ROTA } });
const KEY_WORKER_ROTA_FILTER = Object.freeze({ rota: KEY_WORKER_ROTA });

module.exports = {
  KEY_WORKER_ROTA,
  STAFF_ROTA,
  isKeyWorkerShift,
  worksInAllHomes,
  STAFF_ROTA_FILTER,
  KEY_WORKER_ROTA_FILTER
};
