const mongoose = require('mongoose');

const TIME = [/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'Invalid time format (HH:MM)'];
const YMD = [/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format'];

// One repeating visit in a key worker's weekly pattern.
const entrySchema = new mongoose.Schema({
  // ISO weekday: 1 = Monday ... 7 = Sunday.
  weekday: { type: Number, required: true, min: 1, max: 7 },
  home_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Home', required: [true, 'Home is required'] },
  // Optional; when empty the home's first active service is used when shifts are created.
  service_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Service', default: null },
  start_time: { type: String, required: true, match: TIME },
  end_time: { type: String, required: true, match: TIME },
  shift_type: {
    type: String,
    enum: ['morning', 'day', 'afternoon', 'evening', 'night-wake', 'night-sleep', 'night', 'long_day', 'split'],
    default: 'day'
  },
  service_user_ids: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ServiceUser' }],
  notes: { type: String, maxlength: 500 }
});

/**
 * A key worker's repeating weekly pattern on the key worker rota. "Apply patterns" turns a
 * week of it into draft key worker shifts (Shift.rota = 'key_worker'), which an admin can
 * tweak and then publish. Admin-managed. See routes/keyWorkerRota.js.
 */
const keyWorkerPatternSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  entries: [entrySchema],
  effective_from: { type: String, match: YMD, default: null },
  effective_to: { type: String, match: YMD, default: null },
  is_active: { type: Boolean, default: true }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

keyWorkerPatternSchema.pre('validate', function(next) {
  if (this.effective_from && this.effective_to && this.effective_to < this.effective_from) {
    this.invalidate('effective_to', 'The end date must be on or after the start date');
  }
  next();
});

keyWorkerPatternSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.model('KeyWorkerPattern', keyWorkerPatternSchema);
