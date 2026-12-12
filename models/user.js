const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  name: { type: String, default: "", maxlength: 80 },

  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    index: true
  },

  password: { type: String, default: "" },
  authProvider: { type: String, default: "local" },
  // Google account id ("sub"). Google sign-in matches on this, never on the email
  // string alone; local accounts get it only through an explicit, signed-in link.
  googleId: { type: String, default: undefined },

  // true only after the owner proved control of the mailbox (email code, password
  // reset, or Google). Unset on accounts created before this field: see isEmailVerified.
  emailVerified: { type: Boolean },

  // Incremented to revoke every session token issued before the change.
  tokenVersion: { type: Number, default: 0 },

  twoFactorEnabled: { type: Boolean, default: false },
  twoFactorSecret: { type: String, default: "" },
  twoFactorLastStep: { type: Number, default: 0 },
  // Wrong-code counter and temporary lock, updated atomically (see utils/totp.js).
  twoFactorFailures: { type: Number, default: 0 },
  twoFactorLockedUntil: { type: Date, default: null },

  resetOTP: { type: String, default: null },
  otpExpiry: { type: Date, default: null },
  otpAttempts: { type: Number, default: 0 },
  otpSentAt: { type: Date, default: null },

  verifyCode: { type: String, default: null },
  verifyExpiry: { type: Date, default: null },
  verifyAttempts: { type: Number, default: 0 },
  verifySentAt: { type: Date, default: null },

  // Emailed codes (reset + verification) per rolling 24 h, per account.
  codeWindowStart: { type: Date, default: null },
  codeWindowCount: { type: Number, default: 0 }
}, { timestamps: true });

userSchema.index({ googleId: 1 }, { unique: true, sparse: true });

// Accounts created by Google sign-in before emailVerified existed were proven by
// Google; legacy local accounts were never verified.
function isEmailVerified(user) {
  if (user.emailVerified === true) return true;
  return user.emailVerified == null && user.authProvider === "google";
}

userSchema.methods.isEmailVerified = function () {
  return isEmailVerified(this);
};

userSchema.methods.toPublicJSON = function toPublicJSON() {
  return {
    _id: this._id,
    name: this.name,
    email: this.email,
    authProvider: this.authProvider,
    hasPassword: Boolean(this.password),
    emailVerified: isEmailVerified(this),
    googleLinked: Boolean(this.googleId),
    twoFactorEnabled: this.twoFactorEnabled,
    createdAt: this.createdAt
  };
};

module.exports = mongoose.model("User", userSchema);
module.exports.isEmailVerified = isEmailVerified;
