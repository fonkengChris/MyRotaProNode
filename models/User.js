const mongoose = require('mongoose');
const KeyWorkerAccessSettings = require('./KeyWorkerAccessSettings');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { defaultRateForRole, MAX_HOURLY_RATE_GBP } = require('../utils/payRates');

// Legacy role values that predate a rename, mapped to their current canonical role.
// The DB may still hold `home_manager` docs that were never migrated; we transparently
// treat them as `key_worker` on both read and filtered queries so nothing breaks.
const LEGACY_ROLE_ALIASES = { home_manager: 'key_worker' };

// Reverse map: canonical role -> legacy value(s) it should also match when querying.
const CANONICAL_TO_LEGACY = Object.entries(LEGACY_ROLE_ALIASES).reduce((acc, [legacy, canonical]) => {
  (acc[canonical] = acc[canonical] || []).push(legacy);
  return acc;
}, {});

// Map a stored/incoming role to its canonical value (e.g. home_manager -> key_worker).
function normalizeRole(role) {
  return LEGACY_ROLE_ALIASES[role] || role;
}

// Build a Mongoose filter value for a role that also matches its legacy aliases, so
// `?role=key_worker` (or the raw legacy value) returns un-migrated documents too.
function roleQueryValue(role) {
  const canonical = normalizeRole(role);
  const legacy = CANONICAL_TO_LEGACY[canonical];
  return legacy && legacy.length ? { $in: [canonical, ...legacy] } : canonical;
}

const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

const keyWorkerAccessOverrideFields = {};
for (const [field, values] of Object.entries(KeyWorkerAccessSettings.FIELD_VALUES)) {
  keyWorkerAccessOverrideFields[field] = { type: String, enum: values };
}

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Name is required'],
    trim: true,
    maxlength: [100, 'Name cannot exceed 100 characters']
  },
  email: {
    type: String,
    required: [true, 'Email is required'],
    unique: true,
    lowercase: true,
    trim: true,
    match: [/^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,3})+$/, 'Please enter a valid email']
  },
  phone: {
    type: String,
    required: [true, 'Phone number is required'],
    trim: true,
    match: [/^[\+]?[1-9][\d]{0,15}$/, 'Please enter a valid phone number']
  },
  password: {
    type: String,
    required: [true, 'Password is required'],
    minlength: [8, 'Password must be at least 8 characters long'],
    select: false // Don't include password in queries by default
  },
  // Self-service reset (POST /api/auth/forgot-password). Only the sha256 hash of the
  // emailed token is stored; it is single-use and expires after an hour.
  password_reset_token_hash: {
    type: String,
    select: false
  },
  password_reset_expires: {
    type: Date,
    select: false
  },
  // Set whenever the password changes; JWTs issued before it are rejected by the
  // auth middleware so a reset signs out every old session.
  password_changed_at: {
    type: Date
  },
  // Set when an admin resets the password to a temporary one; the user is sent to
  // Settings › Password until they choose their own.
  must_change_password: {
    type: Boolean,
    default: false
  },
  role: {
    type: String,
    enum: ['admin', 'key_worker', 'senior_staff', 'support_worker'],
    // Normalize legacy aliases on assignment so the enum never rejects old values
    // and every read of `role` returns the canonical role.
    set: normalizeRole,
    default: 'support_worker',
    required: true
  },
  // Individual hourly pay (GBP). New users start at their role's default rate; admins
  // can then set each person's own rate. Hidden from queries by default (pay is
  // private) — routes that need it must select '+hourly_rate' explicitly.
  hourly_rate: {
    type: Number,
    default: function() { return defaultRateForRole(this.role); },
    min: [0, 'Hourly rate cannot be negative'],
    max: [MAX_HOURLY_RATE_GBP, `Hourly rate cannot exceed ${MAX_HOURLY_RATE_GBP}`],
    select: false
  },
  // Per-person overrides of KeyWorkerAccessSettings; a missing field uses the org setting.
  // Admin-only, set through PUT /users/:id/key-worker-access.
  key_worker_access: {
    type: new mongoose.Schema(keyWorkerAccessOverrideFields, { _id: false }),
    select: false
  },
  type: {
    type: String,
    enum: ['fulltime', 'parttime', 'bank'],
    default: 'fulltime',
    required: true
  },
  min_hours_per_week: {
    type: Number,
    default: 40,
    min: [0, 'Minimum hours cannot be negative'],
    max: [168, 'Minimum hours cannot exceed 168 per week']
  },
  // Annual leave entitlement in days for the current leave year. Defaults follow UK
  // statutory convention (5.6 weeks → 28 days for a 5-day full-timer, capped at 28;
  // pro-rata for part-time; 0 for bank staff who accrue instead). Auto-derived from
  // `type` in the pre-save hook unless explicitly set, so managers can override it.
  annual_leave_entitlement_days: {
    type: Number,
    default: 28,
    min: [0, 'Entitlement cannot be negative'],
    max: [366, 'Entitlement cannot exceed 366 days']
  },
  homes: [{
    home_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Home',
      required: true
    },
    is_default: {
      type: Boolean,
      default: false
    }
  }],
  default_home_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Home',
    required: false
  },
  is_active: {
    type: Boolean,
    default: true
  },
  skills: [{
    type: String,
    enum: ['medication', 'personal_care', 'domestic_support', 'social_support', 'specialist_care', 'long_shift']
  }],
  preferred_shift_types: [{
    type: String,
    enum: ['morning', 'day', 'afternoon', 'evening', 'night-wake', 'night-sleep', 'night', 'long_day', 'split', 'overtime', 'one_to_one']
  }],
  max_hours_per_week: {
    type: Number,
    default: 40,
    min: [0, 'Hours cannot be negative'],
    max: [168, 'Hours cannot exceed 168 per week']
  },
  created_at: {
    type: Date,
    default: Date.now
  },
  updated_at: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

// Indexes for performance
userSchema.index({ email: 1 });
userSchema.index({ homes: 1 });
userSchema.index({ default_home_id: 1 });
userSchema.index({ role: 1 });
userSchema.index({ type: 1 });
userSchema.index({ is_active: 1 });

// Normalize legacy role values (e.g. home_manager) on documents hydrated from the DB.
// Setters don't run on init, so this covers reads of un-migrated records — after this
// `user.role` is always canonical, so every requireRole/permission check just works.
userSchema.post('init', function() {
  const normalized = normalizeRole(this.role);
  if (normalized !== this.role) {
    this.role = normalized;
  }
});

// Pre-save middleware to hash password and set default hours based on type
userSchema.pre('save', async function(next) {
  // Set minimum hours based on employment type if not already set
  if (this.isModified('type') && !this.isModified('min_hours_per_week')) {
    switch (this.type) {
      case 'fulltime':
        this.min_hours_per_week = 40;
        break;
      case 'parttime':
        this.min_hours_per_week = 20;
        break;
      case 'bank':
        this.min_hours_per_week = 0;
        break;
    }
  }

  // Derive the statutory annual leave default from employment type, unless the
  // entitlement was explicitly provided (manager override). Part-time is pro-rated
  // against a 40h full-time week; bank staff hold no fixed entitlement (they accrue).
  if (this.isModified('type') && !this.isModified('annual_leave_entitlement_days')) {
    switch (this.type) {
      case 'fulltime':
        this.annual_leave_entitlement_days = 28;
        break;
      case 'parttime':
        this.annual_leave_entitlement_days = Math.min(
          28,
          Math.round(28 * ((this.min_hours_per_week || 0) / 40))
        );
        break;
      case 'bank':
        this.annual_leave_entitlement_days = 0;
        break;
    }
  }

  // Only hash the password if it has been modified (or is new)
  if (!this.isModified('password')) return next();

  // Backdated a second so a token issued in the same second (JWT iat is whole
  // seconds) as this change is still accepted.
  if (!this.isNew) {
    this.password_changed_at = new Date(Date.now() - 1000);
  }

  try {
    // Hash password with cost of 12
    const hashedPassword = await bcrypt.hash(this.password, 12);
    this.password = hashedPassword;
    next();
  } catch (error) {
    next(error);
  }
});

// Instance method to check password
userSchema.methods.comparePassword = async function(candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

// Instance method to start a self-service password reset. Stores the token hash and
// expiry on the document (caller saves) and returns the raw token for the email link.
userSchema.methods.createPasswordResetToken = function() {
  const token = crypto.randomBytes(32).toString('hex');
  this.password_reset_token_hash = hashResetToken(token);
  this.password_reset_expires = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  return token;
};

// Instance method to get user permissions
userSchema.methods.getPermissions = function() {
  const permissions = {
    can_manage_users: ['admin', 'key_worker'].includes(this.role),
    can_manage_rotas: ['admin', 'key_worker', 'senior_staff'].includes(this.role),
    can_approve_requests: ['admin', 'key_worker', 'senior_staff'].includes(this.role),
    can_view_all_homes: this.role === 'admin',
    can_manage_homes: this.role === 'admin',
    can_use_ai_solver: ['admin', 'key_worker'].includes(this.role),
    can_allocate_homes: ['admin', 'key_worker'].includes(this.role)
  };
  
  return permissions;
};

// Instance method to add a home to user's homes array
userSchema.methods.addHome = function(homeId, isDefault = false) {
  // Remove default flag from other homes if this one is being set as default
  if (isDefault) {
    this.homes.forEach(home => home.is_default = false);
  }
  
  // Check if home already exists
  const existingHomeIndex = this.homes.findIndex(home => home.home_id.toString() === homeId.toString());
  
  if (existingHomeIndex !== -1) {
    // Update existing home
    this.homes[existingHomeIndex].is_default = isDefault;
  } else {
    // Add new home
    this.homes.push({ home_id: homeId, is_default: isDefault });
  }
  
  // Update default_home_id if this is the default home
  if (isDefault) {
    this.default_home_id = homeId;
  }
  
  return this;
};

// Instance method to remove a home from user's homes array
userSchema.methods.removeHome = function(homeId) {
  const homeIndex = this.homes.findIndex(home => home.home_id.toString() === homeId.toString());
  
  if (homeIndex !== -1) {
    const removedHome = this.homes[homeIndex];
    this.homes.splice(homeIndex, 1);
    
    // If removed home was default, set first remaining home as default or clear default_home_id
    if (removedHome.is_default) {
      if (this.homes.length > 0) {
        this.homes[0].is_default = true;
        this.default_home_id = this.homes[0].home_id;
      } else {
        this.default_home_id = null;
      }
    }
    
    return true;
  }
  
  return false;
};

// Static method to find users by role and home
// Expose role helpers on the model so routes/services can build legacy-aware filters.
userSchema.statics.normalizeRole = normalizeRole;
userSchema.statics.roleQueryValue = roleQueryValue;
userSchema.statics.hashResetToken = hashResetToken;

userSchema.statics.findByRoleAndHome = function(role, homeId) {
  const roleFilter = roleQueryValue(role);
  if (normalizeRole(role) === 'admin') {
    return this.find({ role: roleFilter });
  }
  return this.find({
    role: roleFilter,
    'homes.home_id': homeId
  });
};

// Virtual for full user info (excluding sensitive data)
userSchema.virtual('publicInfo').get(function() {
  return {
    id: this._id,
    name: this.name,
    email: this.email,
    phone: this.phone,
    role: this.role,
    type: this.type,
    min_hours_per_week: this.min_hours_per_week,
    annual_leave_entitlement_days: this.annual_leave_entitlement_days,
    // Only present when the query selected it (see `select: false` above).
    hourly_rate: this.hourly_rate,
    homes: this.homes,
    default_home_id: this.default_home_id,
    is_active: this.is_active,
    skills: this.skills,
    preferred_shift_types: this.preferred_shift_types,
    max_hours_per_week: this.max_hours_per_week,
    must_change_password: this.must_change_password
  };
});

// Ensure virtual fields are serialized and exclude password
userSchema.set('toJSON', { 
  virtuals: true,
  transform: function(doc, ret) {
    delete ret.password;
    delete ret.password_reset_token_hash;
    delete ret.password_reset_expires;
    return ret;
  }
});
userSchema.set('toObject', { 
  virtuals: true,
  transform: function(doc, ret) {
    delete ret.password;
    delete ret.password_reset_token_hash;
    delete ret.password_reset_expires;
    return ret;
  }
});

module.exports = mongoose.model('User', userSchema);
