/**
 * One-off backfill: give every existing staff member the `long_shift` skill, so the new
 * long-shift rule (utils/longShift.js) doesn't stop anyone already working 12h shifts.
 * Admins then untick it for anyone who shouldn't do shifts over 8 hours.
 *
 * Usage:  MONGODB_URI=... node scripts/grantLongShiftSkill.js [--dry-run]
 * Idempotent: people who already have the skill are left alone.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const { LONG_SHIFT_SKILL } = require('../utils/longShift');

const MONGODB_URI =
  process.env.MONGODB_URI || 'mongodb://localhost:27017/myrotapro';
const DRY_RUN = process.argv.includes('--dry-run');

async function run() {
  console.log('🔌 Connecting to MongoDB:', MONGODB_URI.replace(/\/\/[^@/]*@/, '//***@'));
  await mongoose.connect(MONGODB_URI);

  const filter = { skills: { $ne: LONG_SHIFT_SKILL } };
  const missing = await User.find(filter, 'name is_active').lean();
  console.log(`Found ${missing.length} user(s) without the ${LONG_SHIFT_SKILL} skill${DRY_RUN ? ' (dry run)' : ''}.`);

  if (DRY_RUN) {
    for (const u of missing) console.log(`• ${u.name}${u.is_active === false ? ' (inactive)' : ''}`);
  } else if (missing.length > 0) {
    const result = await User.updateMany(filter, { $addToSet: { skills: LONG_SHIFT_SKILL } });
    console.log(`✅ Granted ${LONG_SHIFT_SKILL} to ${result.modifiedCount} user(s).`);
  }

  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error('❌ Backfill failed:', err);
  await mongoose.disconnect();
  process.exit(1);
});
