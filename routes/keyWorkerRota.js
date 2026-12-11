/**
 * Key worker rota: key workers' visits to homes, kept separate from the staff rota.
 *
 * Visits are ordinary Shift documents with `rota: 'key_worker'` (see utils/rotaKind.js), so
 * attendance, payroll, rest/overlap/cap checks, leave clashes and notifications all apply to
 * the key worker. Each key worker has a repeating weekly pattern (KeyWorkerPattern); "Apply
 * patterns" creates a week of draft visits, which an admin tweaks (through /api/shifts) and
 * publishes. Admins manage everything; key workers can view; other staff only see who is
 * visiting their homes (GET /visits).
 */
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const moment = require('moment-timezone');

const Shift = require('../models/Shift');
const User = require('../models/User');
const Service = require('../models/Service');
const ServiceUser = require('../models/ServiceUser');
const TimeOffRequest = require('../models/TimeOffRequest');
const KeyWorkerPattern = require('../models/KeyWorkerPattern');
const SchedulingConflictService = require('../services/schedulingConflictService');
const { publishDraftAssignments } = require('../services/draftPublishing');
const { requireRole, getUserHomeIds } = require('../middleware/auth');
const { stripDraftAssignments, isDraftAssignment } = require('../utils/draftAssignments');
const { KEY_WORKER_ROTA, KEY_WORKER_ROTA_FILTER } = require('../utils/rotaKind');

const isValidId = (id) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);

// Monday..Sunday (YYYY-MM-DD) of the week starting `value`, or null when it isn't a Monday.
function parseWeek(value) {
  const monday = moment.utc(typeof value === 'string' ? value : '', 'YYYY-MM-DD', true);
  if (!monday.isValid() || monday.isoWeekday() !== 1) return null;
  return {
    monday,
    start: monday.format('YYYY-MM-DD'),
    end: monday.clone().add(6, 'days').format('YYYY-MM-DD')
  };
}

const WEEK_ERROR = { error: 'start must be a Monday in YYYY-MM-DD format' };

// ---- Patterns ------------------------------------------------------------------------------

// Every key worker's pattern (key workers without one get an empty pattern).
router.get('/patterns', requireRole(['admin', 'key_worker']), async (req, res) => {
  try {
    const [keyWorkers, patterns] = await Promise.all([
      User.find({ role: 'key_worker', is_active: true }).select('name email').sort({ name: 1 }).lean(),
      KeyWorkerPattern.find().lean()
    ]);
    const byUser = new Map(patterns.map((p) => [String(p.user_id), p]));
    res.json(keyWorkers.map((kw) => ({
      user: kw,
      pattern: byUser.get(String(kw._id)) || { user_id: kw._id, entries: [], effective_from: null, effective_to: null, is_active: true }
    })));
  } catch (error) {
    console.error('Error fetching key worker patterns:', error);
    res.status(500).json({ error: 'Failed to fetch key worker patterns' });
  }
});

router.put('/patterns/:userId', requireRole(['admin']), async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidId(userId)) return res.status(400).json({ error: 'Invalid key worker' });
    const user = await User.findById(userId).select('role');
    if (!user || user.role !== 'key_worker') {
      return res.status(400).json({ error: 'Patterns can only be set for key workers' });
    }

    const entries = Array.isArray(req.body.entries) ? req.body.entries : [];
    const homeIds = [...new Set(entries.map((e) => String(e.home_id || '')))];
    if (homeIds.some((id) => !isValidId(id))) {
      return res.status(400).json({ error: 'Validation failed', details: ['Every visit needs a home'] });
    }
    // Service users on a visit must live at that visit's home.
    for (const entry of entries) {
      const ids = (entry.service_user_ids || []).map(String);
      if (!ids.length) continue;
      const count = await ServiceUser.countDocuments({ _id: { $in: ids }, home_id: entry.home_id, is_active: { $ne: false } });
      if (count !== new Set(ids).size) {
        return res.status(400).json({ error: 'Validation failed', details: ["Every service user must be active and belong to the visit's home"] });
      }
    }

    const pattern = (await KeyWorkerPattern.findOne({ user_id: userId })) || new KeyWorkerPattern({ user_id: userId });
    pattern.set({
      entries: entries.map((e) => ({
        weekday: Number(e.weekday),
        home_id: e.home_id,
        service_id: isValidId(String(e.service_id || '')) ? e.service_id : null,
        start_time: e.start_time,
        end_time: e.end_time,
        shift_type: e.shift_type || 'day',
        service_user_ids: e.service_user_ids || [],
        notes: e.notes || ''
      })),
      effective_from: req.body.effective_from || null,
      effective_to: req.body.effective_to || null,
      is_active: req.body.is_active !== false
    });
    await pattern.save();
    res.json(pattern);
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: 'Validation failed', details: Object.values(error.errors).map((e) => e.message) });
    }
    console.error('Error saving key worker pattern:', error);
    res.status(500).json({ error: 'Failed to save key worker pattern' });
  }
});

router.delete('/patterns/:userId', requireRole(['admin']), async (req, res) => {
  try {
    if (!isValidId(req.params.userId)) return res.status(400).json({ error: 'Invalid key worker' });
    await KeyWorkerPattern.deleteOne({ user_id: req.params.userId });
    res.json({ message: 'Pattern deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete key worker pattern' });
  }
});

// ---- Week ----------------------------------------------------------------------------------

// The key worker rota for a Mon–Sun week, all homes (optionally one). Admins see drafts.
router.get('/week', requireRole(['admin', 'key_worker']), async (req, res) => {
  try {
    const week = parseWeek(req.query.start);
    if (!week) return res.status(400).json(WEEK_ERROR);
    const filter = { ...KEY_WORKER_ROTA_FILTER, date: { $gte: week.start, $lte: week.end } };
    if (req.query.home_id) {
      if (!isValidId(req.query.home_id)) return res.status(400).json({ error: 'Invalid home_id' });
      filter.home_id = req.query.home_id;
    }
    const shifts = await Shift.find(filter)
      .populate('home_id', 'name service_type')
      .populate('service_id', 'name')
      .populate('service_user_ids', 'name')
      .populate('assigned_staff.user_id', 'name')
      .sort({ date: 1, start_time: 1 });
    const isAdmin = req.user.role === 'admin';
    res.json({
      start: week.start,
      end: week.end,
      has_drafts: isAdmin && shifts.some((s) => s.assigned_staff.some(isDraftAssignment)),
      shifts: isAdmin ? shifts : shifts.map(stripDraftAssignments)
    });
  } catch (error) {
    console.error('Error fetching key worker rota week:', error);
    res.status(500).json({ error: 'Failed to fetch key worker rota' });
  }
});

// Who is visiting: published key worker visits for a week, limited to homes the viewer works
// in (admins and key workers: any home). Names and times only.
router.get('/visits', async (req, res) => {
  try {
    const week = parseWeek(req.query.start);
    if (!week) return res.status(400).json(WEEK_ERROR);
    const filter = { ...KEY_WORKER_ROTA_FILTER, is_active: true, date: { $gte: week.start, $lte: week.end } };

    const seesAll = ['admin', 'key_worker'].includes(req.user.role);
    const ownHomes = seesAll ? null : getUserHomeIds(req.user).map(String);
    if (req.query.home_id) {
      if (!isValidId(req.query.home_id)) return res.status(400).json({ error: 'Invalid home_id' });
      if (ownHomes && !ownHomes.includes(String(req.query.home_id))) return res.json([]);
      filter.home_id = req.query.home_id;
    } else if (ownHomes) {
      filter.home_id = { $in: ownHomes };
    }

    const shifts = await Shift.find(filter)
      .select('home_id date start_time end_time assigned_staff')
      .populate('home_id', 'name')
      .populate('assigned_staff.user_id', 'name')
      .sort({ date: 1, start_time: 1 })
      .lean();
    const visits = [];
    for (const shift of shifts) {
      for (const a of shift.assigned_staff || []) {
        if (isDraftAssignment(a) || a.status === 'declined' || !a.user_id) continue;
        visits.push({
          shift_id: shift._id,
          date: shift.date,
          start_time: shift.start_time,
          end_time: shift.end_time,
          home_id: shift.home_id?._id,
          home_name: shift.home_id?.name,
          key_worker_id: a.user_id._id,
          key_worker_name: a.user_id.name
        });
      }
    }
    res.json(visits);
  } catch (error) {
    console.error('Error fetching key worker visits:', error);
    res.status(500).json({ error: 'Failed to fetch key worker visits' });
  }
});

// Resolve the service for a visit: the one set on it, else the home's first active service.
async function serviceForHome(homeId, cache) {
  const key = String(homeId);
  if (!cache.has(key)) {
    const service = await Service.findOne({ home_ids: homeId, is_active: { $ne: false } }).sort({ name: 1 }).select('_id').lean();
    cache.set(key, service ? service._id : null);
  }
  return cache.get(key);
}

const leaveCovers = (leaves, userId, date) =>
  leaves.some((l) => String(l.user_id) === String(userId) && l.start_date <= date && l.end_date >= date);

/**
 * Create a week of draft key worker shifts from active patterns. Safe to re-run: a visit the
 * key worker already has (same home, date and times) is skipped. Days on approved leave and
 * visits that break a scheduling rule (overlap, rest, weekly cap, unavailability) are skipped
 * and reported, so the admin can add them by hand with an override if they really mean it.
 */
router.post('/week/apply-patterns', requireRole(['admin']), async (req, res) => {
  try {
    const week = parseWeek(req.body.week_start);
    if (!week) return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format' });
    const onlyUser = req.body.user_id && isValidId(String(req.body.user_id)) ? String(req.body.user_id) : null;

    const patternFilter = { is_active: true };
    if (onlyUser) patternFilter.user_id = onlyUser;
    const patterns = await KeyWorkerPattern.find(patternFilter).lean();
    const users = await User.find({ _id: { $in: patterns.map((p) => p.user_id) }, role: 'key_worker', is_active: true })
      .select('name').lean();
    const nameOf = new Map(users.map((u) => [String(u._id), u.name]));

    const [leaves, existing] = await Promise.all([
      TimeOffRequest.find({
        status: 'approved',
        user_id: { $in: users.map((u) => u._id) },
        start_date: { $lte: week.end },
        end_date: { $gte: week.start }
      }).select('user_id start_date end_date').lean(),
      Shift.find({ ...KEY_WORKER_ROTA_FILTER, date: { $gte: week.start, $lte: week.end } })
        .select('home_id date start_time end_time assigned_staff.user_id').lean()
    ]);
    const existingKeys = new Set(existing.flatMap((s) =>
      (s.assigned_staff || []).map((a) => [a.user_id, s.home_id, s.date, s.start_time, s.end_time].join('|'))));

    const created = [];
    const skipped = [];
    const serviceCache = new Map();

    for (const pattern of patterns) {
      const userId = String(pattern.user_id);
      const name = nameOf.get(userId);
      if (!name) continue; // no longer an active key worker

      for (const entry of [...pattern.entries].sort((a, b) => a.weekday - b.weekday || a.start_time.localeCompare(b.start_time))) {
        const date = week.monday.clone().add(entry.weekday - 1, 'days').format('YYYY-MM-DD');
        if (pattern.effective_from && date < pattern.effective_from) continue;
        if (pattern.effective_to && date > pattern.effective_to) continue;
        const describe = `${name}, ${moment.utc(date).format('ddd D MMM')} ${entry.start_time}–${entry.end_time}`;

        const key = [userId, entry.home_id, date, entry.start_time, entry.end_time].join('|');
        if (existingKeys.has(key)) continue;
        if (leaveCovers(leaves, userId, date)) {
          skipped.push({ user_id: userId, date, reason: `${describe}: on approved leave` });
          continue;
        }
        const serviceId = entry.service_id || await serviceForHome(entry.home_id, serviceCache);
        if (!serviceId) {
          skipped.push({ user_id: userId, date, reason: `${describe}: the home has no active service` });
          continue;
        }

        const conflict = await SchedulingConflictService.checkShiftAssignmentConflict(
          userId, date, entry.start_time, entry.end_time,
          { shiftType: entry.shift_type, homeId: entry.home_id, rota: KEY_WORKER_ROTA }
        );
        if (conflict.hasConflict) {
          skipped.push({ user_id: userId, date, reason: `${describe}: ${conflict.message}` });
          continue;
        }

        const shift = new Shift({
          rota: KEY_WORKER_ROTA,
          home_id: entry.home_id,
          service_id: serviceId,
          date,
          start_time: entry.start_time,
          end_time: entry.end_time,
          shift_type: entry.shift_type || 'day',
          service_user_ids: entry.service_user_ids || [],
          required_staff_count: 1,
          notes: entry.notes || '',
          assigned_staff: [{ user_id: userId, status: 'assigned', is_draft: true }]
        });
        await shift.save();
        existingKeys.add(key);
        created.push(shift._id);
      }
    }

    res.json({ shifts_created: created.length, skipped });
  } catch (error) {
    console.error('Error applying key worker patterns:', error);
    res.status(500).json({ error: 'Failed to apply key worker patterns' });
  }
});

// Publish the week's draft visits; each key worker is notified once (coalesced).
router.post('/week/publish', requireRole(['admin']), async (req, res) => {
  try {
    const week = parseWeek(req.body.week_start);
    if (!week) return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format' });
    const published = await publishDraftAssignments(
      { ...KEY_WORKER_ROTA_FILTER, date: { $gte: week.start, $lte: week.end } },
      { 'a.draft_timetable_id': null },
      req.user._id
    );
    res.json({ assignments_published: published });
  } catch (error) {
    console.error('Error publishing key worker rota:', error);
    res.status(500).json({ error: 'Failed to publish key worker rota' });
  }
});

// Throw away the week's draft visits (shifts left with nobody on them are removed too).
router.post('/week/discard', requireRole(['admin']), async (req, res) => {
  try {
    const week = parseWeek(req.body.week_start);
    if (!week) return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format' });
    const filter = { ...KEY_WORKER_ROTA_FILTER, date: { $gte: week.start, $lte: week.end }, 'assigned_staff.is_draft': true };
    const shifts = await Shift.find(filter).select('assigned_staff').lean();
    const discarded = shifts.reduce((n, s) => n + s.assigned_staff.filter(isDraftAssignment).length, 0);
    if (discarded > 0) {
      await Shift.updateMany(filter, { $pull: { assigned_staff: { is_draft: true } } });
      await Shift.deleteMany({
        _id: { $in: shifts.map((s) => s._id) },
        ...KEY_WORKER_ROTA_FILTER,
        assigned_staff: { $size: 0 }
      });
    }
    res.json({ assignments_discarded: discarded });
  } catch (error) {
    console.error('Error discarding key worker drafts:', error);
    res.status(500).json({ error: 'Failed to discard drafts' });
  }
});

module.exports = router;
