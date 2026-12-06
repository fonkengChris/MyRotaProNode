const mongoose = require('mongoose');

/**
 * A manual correction an admin makes to a staff member's final payroll after it has
 * been generated, for things the system could not see (a missed clock-in, an
 * unrecorded sleep-in, a bonus, an overpayment to recover...).
 *
 * Payroll is computed live from shifts, so adjustments are stored separately and
 * added on top of the computed figures (see routes/payroll.js). An adjustment applies
 * to any FINAL payroll report whose date range contains `date`. Every value is a
 * signed delta, so one adjustment can add or remove hours, sleep nights, leave days
 * or a flat amount, and a reason is always required for the audit trail.
 */
const LIMITS = Object.freeze({
  day_hours: 200,
  night_hours: 200,
  sleep_nights: 31,
  leave_days: 31,
  amount: 10000,
});

const ADJUSTMENT_FIELDS = Object.freeze(Object.keys(LIMITS));

const boundedDelta = (field, integer = false) => ({
  type: Number,
  default: 0,
  min: [-LIMITS[field], `${field} cannot be below -${LIMITS[field]}`],
  max: [LIMITS[field], `${field} cannot exceed ${LIMITS[field]}`],
  ...(integer
    ? { validate: { validator: Number.isInteger, message: `${field} must be a whole number` } }
    : {}),
});

const payrollAdjustmentSchema = new mongoose.Schema(
  {
    user_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Staff member is required'],
      index: true,
    },
    // Home the adjustment is attributed to, so it shows in that home's payroll.
    home_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Home',
      default: null,
    },
    // YYYY-MM-DD: the adjustment is included in any final payroll covering this day.
    date: {
      type: String,
      required: [true, 'Date is required'],
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'],
      index: true,
    },
    day_hours: boundedDelta('day_hours'),
    night_hours: boundedDelta('night_hours'),
    sleep_nights: boundedDelta('sleep_nights', true),
    leave_days: boundedDelta('leave_days'),
    // Flat GBP amount: positive = extra pay (bonus, expenses), negative = deduction.
    amount: boundedDelta('amount'),
    reason: {
      type: String,
      required: [true, 'A reason is required'],
      trim: true,
      maxlength: [500, 'Reason cannot exceed 500 characters'],
    },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

payrollAdjustmentSchema.pre('validate', function requireSomeChange(next) {
  if (ADJUSTMENT_FIELDS.every((f) => !Number(this[f]))) {
    this.invalidate('amount', 'An adjustment must change at least one value');
  }
  next();
});

payrollAdjustmentSchema.statics.FIELDS = ADJUSTMENT_FIELDS;
payrollAdjustmentSchema.statics.LIMITS = LIMITS;

module.exports = mongoose.model('PayrollAdjustment', payrollAdjustmentSchema);
