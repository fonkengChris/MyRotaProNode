const express = require('express');
const { STAFF_ROTA_FILTER } = require('../utils/rotaKind');
const mongoose = require('mongoose');
const router = express.Router();
const Timetable = require('../models/Timetable');
const Shift = require('../models/Shift');
const Rota = require('../models/Rota');
const User = require('../models/User');
const { requireRole, getUserHomeIds } = require('../middleware/auth');
const { body, validationResult } = require('express-validator');
const { buildTimetableSnapshot, applySnapshot, withLiveSnapshot, syncTimetable } = require('../services/timetableSync');
const { queueForAssignees } = require('../services/shiftChangeNotifications');
const { publishDraftAssignments } = require('../services/draftPublishing');
const { isLiveAssignment } = require('../utils/draftAssignments');
const { createTimetableHomePdf, homeIdStr, safeFilePart, formatYmd } = require('../utils/timetablePdf');
const { createOutreachTimetablePdf, mondayOf, addDaysYmd } = require('../utils/outreachTimetablePdf');
const Home = require('../models/Home');
const ServiceUser = require('../models/ServiceUser');

function withTimeout(promise, timeoutMs, timeoutMessage) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    })
  ]);
}

function toYmd(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().split('T')[0];
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().split('T')[0];
  return '';
}

/** Normalize snapshot shift_id (ObjectId, string, populated ref, { id }) */
function normalizeShiftIdString(raw) {
  const visited = new WeakSet();

  const normalize = (value, depth) => {
    if (value == null) return null;
    if (depth > 6) return null;

    if (typeof value === 'string') {
      return mongoose.Types.ObjectId.isValid(value) ? value : null;
    }

    if (typeof value === 'object') {
      if (visited.has(value)) return null;
      visited.add(value);

      if (value._id != null && value._id !== value) {
        return normalize(value._id, depth + 1);
      }
      if (value.id != null && value.id !== value) {
        return normalize(value.id, depth + 1);
      }
      if (value.$oid != null && value.$oid !== value) {
        return normalize(value.$oid, depth + 1);
      }
    }

    try {
      const s = String(value);
      return mongoose.Types.ObjectId.isValid(s) ? s : null;
    } catch {
      return null;
    }
  };

  return normalize(raw, 0);
}

function normalizeObjectIdString(raw) {
  const visited = new WeakSet();

  const normalize = (value, depth) => {
    if (value == null) return null;
    if (depth > 6) return null;

    if (typeof value === 'string') {
      return mongoose.Types.ObjectId.isValid(value) ? value : null;
    }

    if (value instanceof mongoose.Types.ObjectId) {
      return value.toString();
    }

    if (typeof value === 'object') {
      if (visited.has(value)) return null;
      visited.add(value);

      if (value._id != null && value._id !== value) {
        return normalize(value._id, depth + 1);
      }
      if (value.id != null && value.id !== value) {
        return normalize(value.id, depth + 1);
      }
      if (value.$oid != null && value.$oid !== value) {
        return normalize(value.$oid, depth + 1);
      }
    }

    try {
      const s = String(value);
      return mongoose.Types.ObjectId.isValid(s) ? s : null;
    } catch {
      return null;
    }
  };

  return normalize(raw, 0);
}

/** Collect unique Shift _ids stored on timetable weekly_rotas snapshots */
function collectShiftObjectIdsFromTimetable(timetable) {
  const ids = new Set();
  const weeks = timetable.weekly_rotas;
  if (!weeks || !Array.isArray(weeks)) return [];
  for (const week of weeks) {
    if (!week.shifts || !Array.isArray(week.shifts)) continue;
    for (const row of week.shifts) {
      const idStr = normalizeShiftIdString(row.shift_id);
      if (idStr) ids.add(idStr);
    }
  }
  return Array.from(ids).map((id) => new mongoose.Types.ObjectId(id));
}

/**
 * IDs of Shift documents to remove: weekly_rotas snapshot + any shift in
 * [start_date, end_date] for timetable homes (covers gaps / legacy rows).
 */
async function getShiftObjectIdsToRemoveForTimetable(timetable) {
  const ids = new Set();
  for (const oid of collectShiftObjectIdsFromTimetable(timetable)) {
    ids.add(String(oid));
  }
  const rawHomeIds = Array.isArray(timetable.home_ids) ? timetable.home_ids : [];
  const homeIdStrings = rawHomeIds.map(normalizeObjectIdString).filter(Boolean);
  const homeIds = homeIdStrings.map((id) => new mongoose.Types.ObjectId(id));
  const startStr = toYmd(timetable.start_date);
  const endStr = toYmd(timetable.end_date);
  if (homeIds && homeIds.length && startStr && endStr) {
    // 1-to-1 shifts are created by admins, not by timetable generation, so they survive.
    const inRange = await Shift.find({
      home_id: { $in: homeIds },
      date: { $gte: startStr, $lte: endStr },
      shift_type: { $ne: 'one_to_one' },
      ...STAFF_ROTA_FILTER // key worker rota shifts are not the timetable's either
    })
      .select('_id')
      .lean();
    for (const doc of inRange) {
      if (doc._id) ids.add(String(doc._id));
    }
  }
  return Array.from(ids).map((id) => new mongoose.Types.ObjectId(id));
}

/**
 * Homes in this timetable a non-admin may see: homes they work in (directly or
 * via their service users) plus any home where they hold an assignment.
 */
function staffVisibleHomeIds(timetable, user) {
  const timetableHomeIds = new Set((timetable.home_ids || []).map((h) => homeIdStr(h)));
  const visible = new Set(getUserHomeIds(user).filter((id) => timetableHomeIds.has(id)));
  const userId = String(user._id);
  for (const week of timetable.weekly_rotas || []) {
    for (const shift of week.shifts || []) {
      if ((shift.assigned_staff || []).some((s) => isLiveAssignment(s) && homeIdStr(s.user_id) === userId)) {
        visible.add(homeIdStr(shift.home_id));
      }
    }
  }
  return visible;
}

// Staff only see published timetables covering a home they work in.
function canStaffViewTimetable(timetable, user) {
  return timetable.status === 'published' && staffVisibleHomeIds(timetable, user).size > 0;
}

/** JSON copy of a timetable trimmed to the given homes, with totals recomputed. */
function scopeTimetableToHomes(timetable, homeIds) {
  const json = timetable.toJSON();
  json.home_ids = (json.home_ids || []).filter((h) => homeIds.has(homeIdStr(h)));
  let totalShifts = 0;
  let totalHours = 0;
  let totalAssignments = 0;
  json.weekly_rotas = (json.weekly_rotas || []).map((week) => {
    // Staff never see unpublished (draft) assignments.
    const shifts = (week.shifts || [])
      .filter((s) => homeIds.has(homeIdStr(s.home_id)))
      .map((s) => ({ ...s, assigned_staff: (s.assigned_staff || []).filter(isLiveAssignment) }));
    const hours = shifts.reduce((t, s) => t + (s.duration_hours || 0), 0);
    const paid = shifts.reduce((t, s) => t + (s.paid_work_hours ?? s.duration_hours ?? 0), 0);
    const assignments = shifts.reduce((t, s) => t + (s.assigned_staff?.length || 0), 0);
    totalShifts += shifts.length;
    totalHours += hours;
    totalAssignments += assignments;
    const { employment_distribution, ...rest } = week;
    return {
      ...rest,
      shifts,
      total_shifts: shifts.length,
      total_hours: hours,
      total_paid_work_hours: paid,
      total_assignments: assignments
    };
  });
  json.total_shifts = totalShifts;
  json.total_hours = totalHours;
  json.total_assignments = totalAssignments;
  json.average_weekly_hours = json.weekly_rotas.length ? totalHours / json.weekly_rotas.length : 0;
  return json;
}

// Get all timetables accessible to the user
router.get('/', async (req, res) => {
  try {
    const { status, home_id, start_date, end_date } = req.query;
    const user = req.user;
    
    // Build base query
    let query = {};
    
    // Filter by status
    if (status) {
      query.status = status;
    }
    
    // Filter by home
    if (home_id) {
      query.home_ids = home_id;
    }
    
    // Filter by date range
    if (start_date || end_date) {
      query.start_date = {};
      if (start_date) query.start_date.$gte = new Date(start_date);
      if (end_date) query.start_date.$lte = new Date(end_date);
    }
    
    // Get all timetables that match the query
    let timetables = await Timetable.find(query)
      .populate('home_ids', 'name location')
      .populate('service_id', 'name')
      .populate('generated_by', 'name email')
      .sort({ created_at: -1 });
    
    if (user.role !== 'admin') {
      // Staff: published timetables for the homes they work in, scoped to those homes
      const scoped = timetables
        .filter((timetable) => canStaffViewTimetable(timetable, user))
        .map((timetable) => scopeTimetableToHomes(timetable, staffVisibleHomeIds(timetable, user)));
      return res.json(scoped);
    }

    const accessibleTimetables = timetables.filter((timetable) => timetable.canUserAccess(user));

    res.json(accessibleTimetables);
  } catch (error) {
    console.error('Error fetching timetables:', error);
    res.status(500).json({ error: 'Failed to fetch timetables' });
  }
});

// ---- Combined outreach timetable (per city, built live from shifts, never stored) ----

const OUTREACH_MAX_WEEKS = 8;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Cities that have at least one community outreach home, with their homes.
router.get('/outreach/cities', requireRole(['admin']), async (req, res) => {
  try {
    const homes = await Home.find({ service_type: 'community_outreach', is_active: { $ne: false } })
      .select('name location.city')
      .lean();
    const byCity = new Map();
    for (const h of homes) {
      const city = String(h.location?.city || '').trim();
      if (!city) continue;
      const key = city.toLowerCase();
      if (!byCity.has(key)) byCity.set(key, { city, homes: [] });
      byCity.get(key).homes.push({ _id: h._id, name: h.name });
    }
    const cities = [...byCity.values()].sort((a, b) => a.city.localeCompare(b.city));
    res.json(cities);
  } catch (error) {
    console.error('Error listing outreach cities:', error);
    res.status(500).json({ error: 'Failed to list outreach cities' });
  }
});

// GET /outreach/pdf?city=Nottingham&start_date=YYYY-MM-DD&weeks=1
router.get('/outreach/pdf', requireRole(['admin']), async (req, res) => {
  try {
    const city = String(req.query.city || '').trim();
    if (!city) return res.status(400).json({ error: 'city is required' });
    const startDate = mondayOf(String(req.query.start_date || ''));
    if (!startDate) return res.status(400).json({ error: 'start_date must be YYYY-MM-DD' });
    const weeks = Number.parseInt(req.query.weeks || '1', 10);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > OUTREACH_MAX_WEEKS) {
      return res.status(400).json({ error: `weeks must be between 1 and ${OUTREACH_MAX_WEEKS}` });
    }

    const homes = await Home.find({
      service_type: 'community_outreach',
      is_active: { $ne: false },
      'location.city': { $regex: `^\\s*${escapeRegex(city)}\\s*$`, $options: 'i' }
    })
      .select('name location.city')
      .sort({ name: 1 })
      .lean();
    if (!homes.length) {
      return res.status(404).json({ error: `No community outreach homes found in ${city}` });
    }

    const endDate = addDaysYmd(startDate, weeks * 7 - 1);
    const shifts = await Shift.find({
      ...STAFF_ROTA_FILTER,
      home_id: { $in: homes.map((h) => h._id) },
      date: { $gte: startDate, $lte: endDate },
      is_active: { $ne: false }
    })
      .populate('home_id', 'name')
      .populate('service_user_id', 'name')
      .populate('assigned_staff.user_id', 'name')
      .lean();

    // A home with exactly one active service user is that client's home.
    const serviceUsers = await ServiceUser.find({ home_id: { $in: homes.map((h) => h._id) }, is_active: { $ne: false } })
      .select('name home_id')
      .lean();
    const suByHome = new Map();
    for (const su of serviceUsers) {
      const k = String(su.home_id);
      suByHome.set(k, [...(suByHome.get(k) || []), su.name]);
    }
    const homeClients = new Map([...suByHome].filter(([, names]) => names.length === 1).map(([k, names]) => [k, names[0]]));

    const cityName = homes[0].location?.city?.trim() || city;
    const doc = createOutreachTimetablePdf({ city: cityName, startDate, weeks, shifts, homes, homeClients });
    const filename = `${safeFilePart(cityName)}_Outreach_${startDate}${weeks > 1 ? `_${weeks}wk` : ''}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    doc.pipe(res);
    doc.end();
  } catch (error) {
    console.error('Error generating outreach timetable PDF:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate outreach PDF' });
    }
  }
});

// Get timetable by ID
router.get('/:id', async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id)
      .populate('home_ids', 'name location')
      .populate('service_id', 'name')
      .populate('generated_by', 'name email');

    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    // Show the rota as it is now, not the stored snapshot (which can lag behind shift edits).
    await withLiveSnapshot(timetable);
    
    if (req.user.role !== 'admin') {
      if (!canStaffViewTimetable(timetable, req.user)) {
        return res.status(403).json({ error: 'Access denied to this timetable' });
      }
      return res.json(scopeTimetableToHomes(timetable, staffVisibleHomeIds(timetable, req.user)));
    }

    res.json(timetable);
  } catch (error) {
    console.error('Error fetching timetable:', error);
    res.status(500).json({ error: 'Failed to fetch timetable' });
  }
});

// Create new timetable (draft)
router.post('/', [
  requireRole(['admin']),
  body('name').trim().isLength({ min: 1, max: 100 }).withMessage('Name is required and must be less than 100 characters'),
  body('description').optional().trim().isLength({ max: 500 }).withMessage('Description must be less than 500 characters'),
  body('home_ids').isArray({ min: 1 }).withMessage('At least one home must be selected'),
  body('service_id').optional({ checkFalsy: true }).isMongoId().withMessage('When provided, service ID must be valid'),
  body('start_date').isISO8601().withMessage('Valid start date is required'),
  body('end_date').isISO8601().withMessage('Valid end date is required'),
  body('total_weeks').isInt({ min: 1, max: 52 }).withMessage('Total weeks must be between 1 and 52')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ 
        error: 'Validation failed', 
        details: errors.array() 
      });
    }
    
    const { name, description, home_ids, service_id: serviceIdBody, start_date, end_date, total_weeks } = req.body;
    
    // Validate date range
    const start = new Date(start_date);
    const end = new Date(end_date);
    
    if (start >= end) {
      return res.status(400).json({ error: 'End date must be after start date' });
    }
    
    // Calculate actual weeks from an inclusive date range.
    // This avoids edge cases when end_date is sent as end-of-day timestamp.
    const millisecondsPerWeek = 7 * 24 * 60 * 60 * 1000;
    const actualWeeks = Math.floor((end - start) / millisecondsPerWeek) + 1;
    const requestedWeeks = Number(total_weeks);
    if (actualWeeks !== requestedWeeks) {
      return res.status(400).json({ 
        error: `Date range spans ${actualWeeks} weeks, but ${requestedWeeks} weeks specified` 
      });
    }
    
    // Create timetable draft (service_id omitted = generate across all services for selected homes)
    const timetablePayload = {
      name,
      description,
      home_ids,
      start_date: start,
      end_date: end,
      total_weeks: requestedWeeks,
      generated_by: req.user._id,
      status: 'draft',
      total_shifts: 0,
      total_hours: 0,
      total_assignments: 0,
      average_weekly_hours: 0,
      weekly_rotas: []
    };
    if (serviceIdBody) {
      timetablePayload.service_id = serviceIdBody;
    }
    const timetable = new Timetable(timetablePayload);
    
    await timetable.save();
    
    res.status(201).json(timetable);
  } catch (error) {
    console.error('Error creating timetable:', error);
    res.status(400).json({ error: 'Failed to create timetable' });
  }
});

// Generate timetable from existing rotas
router.post('/:id/generate', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    if (timetable.status !== 'draft') {
      return res.status(400).json({ error: 'Can only generate draft timetables' });
    }
    
    // Check if user can modify this timetable
    if (timetable.generated_by.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied to modify this timetable' });
    }
    
    // Update status to generating
    timetable.status = 'generating';
    timetable.generation_started_at = new Date();
    await timetable.save();
    
    // Start generation process asynchronously
    generateTimetableAsync(timetable._id, req.user._id);
    
    res.json({ 
      message: 'Timetable generation started', 
      timetable_id: timetable._id,
      status: 'generating'
    });
  } catch (error) {
    console.error('Error starting timetable generation:', error);
    res.status(500).json({ error: 'Failed to start timetable generation' });
  }
});

// Check timetable generation status
router.get('/:id/status', async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id).select('status generation_started_at generation_completed_at generation_duration_ms conflicts_detected generation_errors generated_by is_public accessible_by_roles accessible_by_users');
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    // Check if user can access this timetable
    if (!timetable.canUserAccess(req.user)) {
      return res.status(403).json({ error: 'Access denied to this timetable' });
    }
    
    res.json({
      status: timetable.status,
      generation_started_at: timetable.generation_started_at,
      generation_completed_at: timetable.generation_completed_at,
      generation_duration_ms: timetable.generation_duration_ms,
      conflicts_detected: timetable.conflicts_detected,
      generation_errors: timetable.generation_errors
    });
  } catch (error) {
    console.error('Error checking timetable status:', error);
    res.status(500).json({ error: 'Failed to check timetable status' });
  }
});

// Update timetable (only draft status)
router.put('/:id', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    if (timetable.status !== 'draft') {
      return res.status(400).json({ error: 'Can only update draft timetables' });
    }
    
    // Check if user can modify this timetable
    if (timetable.generated_by.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied to modify this timetable' });
    }
    
    // Only allow updating certain fields
    const allowedUpdates = ['name', 'description', 'is_public', 'accessible_by_roles', 'accessible_by_users'];
    const updates = {};
    
    allowedUpdates.forEach(field => {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    });
    
    const updatedTimetable = await Timetable.findByIdAndUpdate(
      req.params.id,
      updates,
      { new: true, runValidators: true }
    );
    
    res.json(updatedTimetable);
  } catch (error) {
    console.error('Error updating timetable:', error);
    res.status(400).json({ error: 'Failed to update timetable' });
  }
});

// Publish timetable
router.post('/:id/publish', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    // Check if user can modify this timetable
    if (timetable.generated_by.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied to modify this timetable' });
    }
    
    if (timetable.status !== 'generated') {
      return res.status(400).json({ error: 'Can only publish generated timetables' });
    }
    
    // Re-check now: leave approved since the last sync may clash with draft assignments.
    const snapshot = await buildTimetableSnapshot(timetable);
    if (snapshot.errors.length === 0) applySnapshot(timetable, snapshot);
    if (timetable.conflicts_detected > 0) {
      timetable.status = 'draft';
      await timetable.save();
      return res.status(400).json({
        error: `Cannot publish: ${timetable.conflicts_detected} conflict(s) to resolve in the Rota Editor first (e.g. staff on approved leave)`
      });
    }
    
    // Allocate: the draft assignments go live and their staff are notified once each.
    const assignmentsPublished = await publishDraftAssignments(
      { 'assigned_staff.draft_timetable_id': timetable._id },
      { 'a.draft_timetable_id': timetable._id },
      req.user._id
    );

    await timetable.publish();
    await timetable.save();
    
    res.json({ ...timetable.toJSON(), assignments_published: assignmentsPublished });
  } catch (error) {
    console.error('Error publishing timetable:', error);
    res.status(400).json({ error: 'Failed to publish timetable' });
  }
});

// Discard a generated timetable's draft: its draft assignments are removed (live ones are kept,
// nobody is notified) and the timetable goes back to "not generated" so it can be regenerated.
router.post('/:id/discard-draft', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    const isGeneratedDraft = timetable.status === 'generated' ||
      (timetable.status === 'draft' && timetable.generation_completed_at);
    if (!isGeneratedDraft) {
      return res.status(400).json({ error: 'Only a generated, unpublished timetable has a draft to discard' });
    }

    const filter = { 'assigned_staff.draft_timetable_id': timetable._id };
    const shifts = await Shift.find(filter).select('assigned_staff.draft_timetable_id').lean();
    const discarded = shifts.reduce(
      (n, s) => n + s.assigned_staff.filter((a) => String(a.draft_timetable_id) === String(timetable._id)).length,
      0
    );

    // Reset first so the shift writes below don't re-sync a snapshot that is being thrown away.
    timetable.status = 'draft';
    timetable.generation_completed_at = null;
    timetable.generation_errors = [];
    applySnapshot(timetable, { weeklyRotas: [], totalShifts: 0, totalHours: 0, totalAssignments: 0, totalConflicts: 0 });
    await timetable.save();

    if (discarded > 0) {
      await Shift.updateMany(filter, { $pull: { assigned_staff: { draft_timetable_id: timetable._id } } });
    }

    res.json({ ...timetable.toJSON(), assignments_discarded: discarded });
  } catch (error) {
    console.error('Error discarding timetable draft:', error);
    res.status(500).json({ error: 'Failed to discard draft' });
  }
});

// Archive timetable
router.post('/:id/archive', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    // Check if user can modify this timetable
    if (timetable.generated_by.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied to modify this timetable' });
    }
    
    await timetable.archive();
    await timetable.save();
    
    res.json(timetable);
  } catch (error) {
    console.error('Error archiving timetable:', error);
    res.status(400).json({ error: 'Failed to archive timetable' });
  }
});

// Unarchive timetable (admin): restores published/generated status and re-syncs with the live rota
router.post('/:id/unarchive', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);

    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    if (timetable.status !== 'archived') {
      return res.status(400).json({ error: 'Only archived timetables can be unarchived' });
    }

    timetable.unarchive();
    await timetable.save();

    // Bring the stored snapshot up to date with shift edits made while it was archived.
    await syncTimetable(timetable._id).catch(error =>
      console.error(`Timetable ${timetable._id} re-sync after unarchive failed:`, error)
    );

    res.json(await Timetable.findById(timetable._id));
  } catch (error) {
    console.error('Error unarchiving timetable:', error);
    res.status(500).json({ error: 'Failed to unarchive timetable' });
  }
});

// Delete timetable (draft, generated, published, or archived — not while generating)
router.delete('/:id', [
  requireRole(['admin'])
], async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    if (timetable.status === 'generating') {
      return res.status(400).json({ error: 'Cannot delete a timetable while generation is in progress' });
    }

    if (timetable.status === 'published') {
      return res.status(400).json({
        error:
          'Published timetables are locked. Archive this timetable first if you need to remove it.'
      });
    }

    // Check if user can modify this timetable
    if (timetable.generated_by.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied to modify this timetable' });
    }

    // Remove live Shift documents and rota references (snapshot IDs + shifts in timetable date/home scope)
    const shiftIds = await getShiftObjectIdsToRemoveForTimetable(timetable);
    let shiftsDeleted = 0;
    if (shiftIds.length > 0) {
      const rotasAffectedIds = await Rota.distinct('_id', { shifts: { $in: shiftIds } });
      await Rota.updateMany({ shifts: { $in: shiftIds } }, { $pullAll: { shifts: shiftIds } });
      if (rotasAffectedIds.length) {
        await Rota.deleteMany({ _id: { $in: rotasAffectedIds }, shifts: { $size: 0 } });
      }
      const shiftsToDelete = await Shift.find({ _id: { $in: shiftIds } }).lean();
      const del = await Shift.deleteMany({ _id: { $in: shiftIds } });
      queueForAssignees(req.user._id, shiftsToDelete, 'cancelled');
      shiftsDeleted = del.deletedCount ?? 0;
    }

    await Timetable.findByIdAndDelete(req.params.id);
    res.json({
      message: 'Timetable deleted successfully',
      shifts_deleted: shiftsDeleted
    });
  } catch (error) {
    console.error('Error deleting timetable:', error);
    res.status(500).json({ error: 'Failed to delete timetable', details: error?.message });
  }
});

// Get timetable summary for dashboard
router.get('/:id/summary', async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    // Check if user can access this timetable
    if (!timetable.canUserAccess(req.user)) {
      return res.status(403).json({ error: 'Access denied to this timetable' });
    }
    
    res.json(timetable.getSummary());
  } catch (error) {
    console.error('Error fetching timetable summary:', error);
    res.status(500).json({ error: 'Failed to fetch timetable summary' });
  }
});

// Get weekly breakdown for timetable
router.get('/:id/weekly-breakdown', async (req, res) => {
  try {
    const timetable = await Timetable.findById(req.params.id);
    
    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    
    // Check if user can access this timetable
    if (!timetable.canUserAccess(req.user)) {
      return res.status(403).json({ error: 'Access denied to this timetable' });
    }
    
    res.json(timetable.getWeeklyBreakdown());
  } catch (error) {
    console.error('Error fetching weekly breakdown:', error);
    res.status(500).json({ error: 'Failed to fetch weekly breakdown' });
  }
});

// PDF export for one home (live shift data; archived timetables print their frozen snapshot)
router.get('/:id/homes/:homeId/pdf', async (req, res) => {
  try {
    const { homeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(homeId)) {
      return res.status(400).json({ error: 'Invalid home ID' });
    }

    const timetable = await Timetable.findById(req.params.id).populate('home_ids', 'name location');

    if (!timetable) {
      return res.status(404).json({ error: 'Timetable not found' });
    }
    // Print the rota as it is now, not the stored snapshot (which can lag behind shift edits).
    await withLiveSnapshot(timetable);

    const hasAccess = req.user.role === 'admin'
      ? timetable.canUserAccess(req.user)
      : canStaffViewTimetable(timetable, req.user) && staffVisibleHomeIds(timetable, req.user).has(homeId);
    if (!hasAccess) {
      return res.status(403).json({ error: 'Access denied to this timetable' });
    }

    const allowedPdfStatuses = ['generated', 'published', 'archived'];
    if (!allowedPdfStatuses.includes(timetable.status)) {
      return res.status(400).json({
        error: 'PDF export is only available after the timetable has been generated'
      });
    }

    const timetableHomeIds = (timetable.home_ids || []).map((h) => homeIdStr(h));
    if (!timetableHomeIds.includes(homeId)) {
      return res.status(400).json({ error: 'That home is not included in this timetable' });
    }

    let homeName = 'Home';
    for (const h of timetable.home_ids || []) {
      if (homeIdStr(h) === homeId && typeof h === 'object' && h.name) {
        homeName = h.name;
        break;
      }
    }

    // Optional ?week=N prints a single week so each week can be printed separately.
    let weekNumber = null;
    let weekSuffix = '';
    if (req.query.week != null && req.query.week !== '') {
      weekNumber = parseInt(req.query.week, 10);
      const week = Number.isInteger(weekNumber)
        ? (timetable.weekly_rotas || []).find((w) => Number(w.week_number) === weekNumber)
        : null;
      if (!week) {
        return res.status(400).json({ error: 'That week is not part of this timetable' });
      }
      weekSuffix = `_Week${weekNumber}_${formatYmd(week.week_start_date)}`;
    }

    const doc = createTimetableHomePdf(timetable, homeId, { homeName, weekNumber });
    const filename = `${safeFilePart(timetable.name)}_${safeFilePart(homeName)}${weekSuffix}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    doc.pipe(res);
    doc.end();
  } catch (error) {
    console.error('Error generating timetable PDF:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate PDF' });
    }
  }
});

// Async function to generate timetable
async function generateTimetableAsync(timetableId, userId) {
  try {
    const timetable = await Timetable.findById(timetableId);
    if (!timetable) {
      throw new Error('Timetable not found');
    }
    
    console.log(`Starting timetable generation for ${timetable.name}...`);
    
    // Import AI Solver
    const AISolver = require('../services/aiSolver');
    const aiSolver = new AISolver();
    
    const generationErrors = [];
    
    // One solver run for the full timetable range so weeks are solved in order with fairness
    // (weekends / load) carried from earlier weeks instead of repeating the same pattern each week.
    const perWeekGenerationTimeoutMs = 2 * 60 * 1000; // 2 minutes per week
    const fullGenerationTimeoutMs = perWeekGenerationTimeoutMs * Math.max(1, timetable.total_weeks);

    try {
      console.log(
        `Running AI solver once for full period (${timetable.total_weeks} week(s)): ${toYmd(timetable.start_date)} – ${toYmd(timetable.end_date)}`
      );
      const result = await withTimeout(
        aiSolver.generateRota(
          new Date(timetable.start_date),
          new Date(timetable.end_date),
          timetable.home_ids,
          timetable.service_id ?? undefined,
          [],
          // Assignments stay drafts until the timetable is published ("Allocate & publish").
          { notifyActorId: userId, draft: { timetableId: timetable._id } }
        ),
        fullGenerationTimeoutMs,
        `Timetable generation timed out after ${fullGenerationTimeoutMs / 1000} seconds`
      );

      if (!result.success) {
        throw new Error(result.error || 'AI generation failed');
      }
    } catch (error) {
      console.error('Timetable AI solver failed:', error);
      generationErrors.push({
        week: 0,
        error: error.message,
        timestamp: new Date()
      });
    }

    const snapshot = await buildTimetableSnapshot(timetable);
    generationErrors.push(...snapshot.errors);

    // Update timetable with results
    const generationCompletedAt = new Date();
    const generationDuration = generationCompletedAt - timetable.generation_started_at;

    applySnapshot(timetable, snapshot);
    timetable.generation_errors = generationErrors;
    timetable.generation_completed_at = generationCompletedAt;
    timetable.generation_duration_ms = generationDuration;
    
    // Set status based on results
    if (generationErrors.length === 0 && snapshot.totalConflicts === 0) {
      timetable.status = 'generated';
    } else {
      timetable.status = 'draft'; // Keep as draft if there are errors or conflicts
    }
    
    await timetable.save();
    
    console.log(`Timetable generation completed for ${timetable.name}: ${snapshot.totalShifts} shifts, ${snapshot.totalHours} hours, ${snapshot.totalAssignments} assignments, ${snapshot.totalConflicts} conflicts, ${generationErrors.length} errors`);
    
  } catch (error) {
    console.error('Timetable generation failed:', error);
    
    // Update timetable with error status
    try {
      const timetable = await Timetable.findById(timetableId);
      if (timetable) {
        timetable.status = 'draft';
        timetable.generation_errors.push({
          week: 0,
          error: error.message,
          timestamp: new Date()
        });
        await timetable.save();
      }
    } catch (updateError) {
      console.error('Failed to update timetable with error:', updateError);
    }
  }
}

module.exports = router;
