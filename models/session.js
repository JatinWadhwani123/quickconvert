const mongoose = require("mongoose");

// One row per signed-in browser ("device"). The cookie holds a random session id;
// only its SHA-256 hash is stored here (the _id), so a database leak does not
// reveal usable cookies.
const sessionSchema = new mongoose.Schema({
  _id: { type: String, required: true }, // sha256(session id)
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  // Stable public handle for this browser; it survives session-id rotation, so
  // "sign out this device" removes every id the browser has held.
  deviceId: { type: String, required: true },
  // Synchronizer CSRF token for this browser (sent by the page in X-CSRF-Token).
  csrfToken: { type: String, required: true },
  // The user's tokenVersion when issued: bumping it (password change, 2FA change,
  // "log out everywhere", reset) invalidates every row at once.
  v: { type: Number, default: 0 },
  // When the user signed in on this device (kept across rotation).
  createdAt: { type: Date, required: true },
  // When this particular session id was issued.
  issuedAt: { type: Date, required: true },
  lastSeenAt: { type: Date, required: true },
  // Idle expiry (slides forward with use, never past absoluteExpiresAt). MongoDB
  // deletes expired rows through the TTL index below.
  expiresAt: { type: Date, required: true },
  absoluteExpiresAt: { type: Date, required: true },
  // Set when this id was replaced by a newer one: it keeps working until then so
  // requests already in flight from other tabs do not fail.
  graceUntil: { type: Date, default: null },
  userAgent: { type: String, default: "", maxlength: 200 }
}, { versionKey: false });

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ user: 1, deviceId: 1 });

module.exports = mongoose.model("Session", sessionSchema);
