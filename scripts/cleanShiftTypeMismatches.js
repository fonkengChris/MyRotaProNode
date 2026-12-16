/**
 * One-off clean-up: fix weekly-schedule slots (and future rota shifts) whose shift_type
 * doesn't match their times, and clear seed notes ("Morning shift - 8 hours") that
 * contradict the slot they're on.
 *
 * Rules (audit of prod, 2026-12-14):
 *   - morning lasting >= 10h            -> long_day   (e.g. 08:00-20:00)
 *   - morning starting 12:00-16:59      -> afternoon  (e.g. 13:00-17:00)
 *   - morning starting >= 17:00         -> evening    (e.g. 18:00-19:00)
 *   - night-* that doesn't run overnight -> daytime type by times (e.g. night-sleep 10:00-18:00 -> day)
 *   - afternoon starting before 11:00, >= 7h -> day (High Street 10:00-18:00)
 *   - afternoon 10:00-06:00 -> day 10:00-18:00 (typo; user confirmed)
 * Left alone on purpose: evening 15:00-23:00 (user decision), morning 07-15 / 09-17, short
 * outreach "afternoon" visits like 10:00-15:00, night-sleep 20:00-08:00.
 *
 * Shifts: only those dated today or later (past payroll unchanged), background rota only.
 * Staff are notified only where times change; a pure relabel is silent (user decision).
 *
 * Usage:  MONGODB_URI=... node scripts/cleanShiftTypeMismatches.js            (dry run)
 *         MONGODB_URI=... node scripts/cleanShiftTypeMismatches.js --apply    (write)
 * Writes a rollback file (previous values) to scripts/output/ on --apply. Idempotent.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const WeeklySchedule = require('../models/WeeklySchedule');
const Shift = require('../models/Shift');
const User = require('../models/User');
const Home = require('../models/Home');
const {
  queueShiftEdited,
  flushShiftChangeNotifications,
} = require('../services/shiftChangeNotifications');

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/myrotapro';
const APPLY = process.argv.includes('--apply');
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const overnight = (s, e) => mins(e) <= mins(s);
const hours = (s, e) => ((mins(e) - mins(s) + (overnight(s, e) ? 1440 : 0)) / 60);

function daytimeType(start, end) {
  const dur = hours(start, end);
  const s = mins(start);
  if (dur >= 10) return 'long_day';
  if (s >= 17 * 60) return 'evening';
  if (s >= 12 * 60) return 'afternoon';
  return mins(end) <= 14 * 60 ? 'morning' : 'day';
}

/** Returns { shift_type, start_time, end_time } fixed, or null if the slot is fine. */
function fixSlot({ shift_type: type, start_time: start, end_time: end }) {
  if (type === 'afternoon' && start === '10:00' && end === '06:00') {
    return { shift_type: 'day', start_time: '10:00', end_time: '18:00' };
  }
  let next = type;
  if (type === 'morning') {
    if (hours(start, end) >= 10 || mins(start) >= 12 * 60) next = daytimeType(start, end);
  } else if (type.startsWith('night')) {
    if (!overnight(start, end) && mins(start) < 19 * 60) next = daytimeType(start, end);
  } else if (type === 'afternoon') {
    if (mins(start) < 11 * 60 && hours(start, end) >= 7 && !overnight(start, end)) next = daytimeType(start, end);
  }
  return next === type ? null : { shift_type: next, start_time: start, end_time: end };
}

// Seed notes look like "Waking night shift - 8 hours". Clear one if it names a different
// type, or a different length, from the (fixed) slot.
const NOTE_TYPES = [
  [/^waking night/i, ['night-wake', 'night']],
  [/^sleep night/i, ['night-sleep']],
  [/^(early )?morning/i, ['morning']],
  [/^afternoon/i, ['afternoon']],
  [/^evening/i, ['evening']],
  [/^day/i, ['day', 'long_day']],
];
function noteContradicts(note, slot) {
  if (!note) return false;
  const match = NOTE_TYPES.find(([re]) => re.test(note.trim()));
  if (!match) return false; // a human-written note: leave it
  if (!match[1].includes(slot.shift_type)) return true;
  const h = note.match(/-\s*(\d+(?:\.\d+)?)\s*hours?/i);
  return Boolean(h && Number(h[1]) !== hours(slot.start_time, slot.end_time));
}

const label = (s) => `${s.shift_type} ${s.start_time}-${s.end_time}`;

async function run() {
  console.log(`🔌 ${MONGODB_URI.replace(/\/\/[^@/]*@/, '//***@')} ${APPLY ? '(APPLY)' : '(dry run)'}`);
  await mongoose.connect(MONGODB_URI);
  const homeNames = new Map((await Home.find({}, 'name').lean()).map((h) => [String(h._id), h.name]));
  const rollback = { weekly: [], shifts: [] };

  // ---- Weekly schedules ----
  let slotFixes = 0;
  for (const ws of await WeeklySchedule.find({}).lean()) {
    const $set = {};
    for (const day of DAYS) {
      (ws.schedule?.[day]?.shifts || []).forEach((slot, i) => {
        const fixed = fixSlot(slot) || { shift_type: slot.shift_type, start_time: slot.start_time, end_time: slot.end_time };
        const changedSlot = label(fixed) !== label(slot);
        const clearNote = noteContradicts(slot.notes, fixed);
        if (!changedSlot && !clearNote) return;
        const p = `schedule.${day}.shifts.${i}`;
        if (changedSlot) Object.assign($set, { [`${p}.shift_type`]: fixed.shift_type, [`${p}.start_time`]: fixed.start_time, [`${p}.end_time`]: fixed.end_time });
        if (clearNote) $set[`${p}.notes`] = '';
        rollback.weekly.push({ schedule_id: ws._id, day, index: i, slot_id: slot._id, before: { shift_type: slot.shift_type, start_time: slot.start_time, end_time: slot.end_time, notes: slot.notes } });
        slotFixes++;
        console.log(`  [weekly] ${homeNames.get(String(ws.home_id))} ${day.slice(0, 3)} #${i}: ${label(slot)}${changedSlot ? ` → ${label(fixed)}` : ''}${clearNote ? `  (note cleared: "${slot.notes}")` : ''}`);
      });
    }
    if (APPLY && Object.keys($set).length) await WeeklySchedule.updateOne({ _id: ws._id }, { $set });
  }

  // ---- Future rota shifts ----
  const today = moment.tz('Europe/London').format('YYYY-MM-DD');
  const shifts = await Shift.find({ date: { $gte: today }, rota: { $ne: 'key_worker' }, shift_type: { $ne: 'one_to_one' } }).lean();
  const actor = APPLY ? await User.findOne({ role: 'admin', is_active: true }).select('_id').lean() : null;
  let shiftFixes = 0;
  let notified = 0;
  for (const shift of shifts) {
    const fixed = fixSlot(shift) || { shift_type: shift.shift_type, start_time: shift.start_time, end_time: shift.end_time };
    const changedSlot = label(fixed) !== label(shift);
    const clearNote = noteContradicts(shift.notes, fixed);
    if (!changedSlot && !clearNote) continue;
    const $set = { ...(changedSlot ? fixed : {}), ...(clearNote ? { notes: '' } : {}) };
    const timesChanged = fixed.start_time !== shift.start_time || fixed.end_time !== shift.end_time;
    rollback.shifts.push({ shift_id: shift._id, before: { shift_type: shift.shift_type, start_time: shift.start_time, end_time: shift.end_time, notes: shift.notes } });
    shiftFixes++;
    console.log(`  [shift] ${shift.date} ${homeNames.get(String(shift.home_id))}: ${label(shift)}${changedSlot ? ` → ${label(fixed)}` : ''}${clearNote ? '  (note cleared)' : ''}${timesChanged ? '  ⏰ times change, staff notified' : ''}`);
    if (!APPLY) continue;
    await Shift.updateOne({ _id: shift._id }, { $set });
    if (timesChanged && actor) {
      queueShiftEdited(actor._id, shift, { ...shift, ...$set });
      notified++;
    }
  }

  console.log(`\nWeekly slots to fix: ${slotFixes}   Future shifts to fix: ${shiftFixes}`);
  if (APPLY) {
    await flushShiftChangeNotifications();
    const out = path.join(__dirname, 'output', `cleanShiftTypeMismatches-rollback-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(rollback, null, 2));
    console.log(`✅ Applied. Notified staff on ${notified} shift(s). Rollback data: ${out}`);
  } else {
    console.log('Dry run only. Re-run with --apply to write.');
  }
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('❌', err);
  await mongoose.disconnect();
  process.exit(1);
});
