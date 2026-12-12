// Server-side sessions in an HttpOnly cookie (SEC-008).
//
//  * Cookie: a random 256-bit id. In production it is "__Host-qc_sid" with
//    HttpOnly; Secure; SameSite=Lax; Path=/ (the __Host- prefix forbids a Domain
//    attribute, so no subdomain can plant or overwrite it).
//  * Lax, not Strict: Google's sign-in callback is a cross-site top-level
//    navigation that must carry the cookie. Lax still withholds it from
//    cross-site POST/PUT/DELETE, fetch and iframe requests.
//  * Database: one row per browser, keyed by sha256(id). Idle expiry 7 days
//    (refreshed at most once an hour), absolute expiry 30 days, id rotated every
//    24 hours with a 60-second grace period for parallel tabs.
//  * CSRF: every row has its own random token; authenticated state-changing
//    requests must send it in X-CSRF-Token (see middleware/authMiddleware.js).
const crypto = require("crypto");

const env = require("../config/env");
const Session = require("../models/session");
const User = require("../models/user");
const { readCookie } = require("../utils/cookies");
const { sha256, timingSafeEqualHex } = require("../utils/tokens");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IDLE_MS = 7 * DAY;
const ABSOLUTE_MS = 30 * DAY;
const ROTATE_AFTER_MS = DAY;
const TOUCH_EVERY_MS = HOUR;
const GRACE_MS = 60 * 1000;
const MFA_TTL_MS = 5 * 60 * 1000;

// Names and flags for a given environment (exported so tests can check the
// production values without running in production).
function cookieSettings(isProduction = env.isProduction) {
  const base = { secure: isProduction, sameSite: "lax", path: "/" };
  return {
    session: { name: isProduction ? "__Host-qc_sid" : "qc_sid", options: { ...base, httpOnly: true } },
    // Pending second factor: proves the password step passed (signed, 5 minutes).
    mfa: { name: isProduction ? "__Host-qc_mfa" : "qc_mfa", options: { ...base, httpOnly: true, maxAge: MFA_TTL_MS } },
    // Readable by page scripts and carries no authority: it only lets the nav show
    // "Log out" before /api/auth/session answers. The server never trusts it.
    hint: { name: "qc_signed_in", options: { ...base, httpOnly: false } }
  };
}

const COOKIES = cookieSettings();

const randomToken = () => crypto.randomBytes(32).toString("base64url");
const clampUa = value => String(value || "").slice(0, 200);

function setSessionCookies(res, sid, absoluteExpiresAt) {
  const maxAge = Math.max(0, absoluteExpiresAt.getTime() - Date.now());
  res.cookie(COOKIES.session.name, sid, { ...COOKIES.session.options, maxAge });
  res.cookie(COOKIES.hint.name, "1", { ...COOKIES.hint.options, maxAge });
}

function clearSessionCookies(res) {
  res.clearCookie(COOKIES.session.name, COOKIES.session.options);
  res.clearCookie(COOKIES.hint.name, COOKIES.hint.options);
}

function setMfaCookie(res, mfaToken) {
  res.cookie(COOKIES.mfa.name, mfaToken, COOKIES.mfa.options);
}

function clearMfaCookie(res) {
  const { maxAge, ...options } = COOKIES.mfa.options;
  res.clearCookie(COOKIES.mfa.name, options);
}

const readSessionId = req => {
  const value = readCookie(req, COOKIES.session.name);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
};
const readMfaCookie = req => readCookie(req, COOKIES.mfa.name);

async function insertRow(sid, fields) {
  await Session.create({ _id: sha256(sid), ...fields });
}

// Signs a user in on this browser. Any session the browser already had is
// deleted first, so a session id planted before login can never become
// authenticated (session fixation).
async function startSession(req, res, user, { deviceId, csrfToken } = {}) {
  const previous = readSessionId(req);
  if (previous) await Session.deleteOne({ _id: sha256(previous) });

  const now = new Date();
  const sid = randomToken();
  const absoluteExpiresAt = new Date(now.getTime() + ABSOLUTE_MS);
  const row = {
    user: user._id,
    deviceId: deviceId || crypto.randomBytes(12).toString("hex"),
    csrfToken: csrfToken || randomToken(),
    v: user.tokenVersion || 0,
    createdAt: now,
    issuedAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + IDLE_MS),
    absoluteExpiresAt,
    userAgent: clampUa(req.get("user-agent"))
  };
  await insertRow(sid, row);
  clearMfaCookie(res);
  setSessionCookies(res, sid, absoluteExpiresAt);
  req.session = { ...row, _id: sha256(sid) };
  return { csrfToken: row.csrfToken };
}

// Replaces the session id of an existing row (same device, CSRF token and
// absolute expiry). Only one of several parallel requests wins the rotation; the
// others keep using the old id during its grace period.
async function rotate(req, res, row) {
  const now = new Date();
  const graceUntil = new Date(now.getTime() + GRACE_MS);
  const claimed = await Session.findOneAndUpdate(
    { _id: row._id, graceUntil: null },
    { $set: { graceUntil, expiresAt: graceUntil } },
    { returnDocument: "after" }
  );
  if (!claimed) return row;
  const sid = randomToken();
  const next = {
    user: row.user,
    deviceId: row.deviceId,
    csrfToken: row.csrfToken,
    v: row.v,
    createdAt: row.createdAt,
    issuedAt: now,
    lastSeenAt: now,
    expiresAt: new Date(Math.min(now.getTime() + IDLE_MS, new Date(row.absoluteExpiresAt).getTime())),
    absoluteExpiresAt: row.absoluteExpiresAt,
    userAgent: row.userAgent
  };
  await insertRow(sid, next);
  setSessionCookies(res, sid, new Date(row.absoluteExpiresAt));
  return { ...next, _id: sha256(sid) };
}

// Loads and validates the browser's session. Returns { session, user } or null
// (and clears the cookies when they no longer refer to a valid session).
async function loadSession(req, res) {
  const sid = readSessionId(req);
  if (!sid) {
    if (readCookie(req, COOKIES.session.name) || readCookie(req, COOKIES.hint.name)) clearSessionCookies(res);
    return null;
  }

  const now = Date.now();
  const row = await Session.findOne({ _id: sha256(sid) });
  const invalid = async () => {
    if (row) await Session.deleteOne({ _id: row._id });
    clearSessionCookies(res);
    return null;
  };
  if (!row) return invalid();
  if (new Date(row.expiresAt).getTime() <= now || new Date(row.absoluteExpiresAt).getTime() <= now) return invalid();

  const user = await User.findById(row.user);
  if (!user || (user.tokenVersion || 0) !== (row.v || 0)) return invalid();

  let session = row.toObject ? row.toObject() : row;
  if (!session.graceUntil && now - new Date(session.issuedAt).getTime() > ROTATE_AFTER_MS) {
    session = await rotate(req, res, session);
  } else if (!session.graceUntil && now - new Date(session.lastSeenAt).getTime() > TOUCH_EVERY_MS) {
    const expiresAt = new Date(Math.min(now + IDLE_MS, new Date(session.absoluteExpiresAt).getTime()));
    await Session.updateOne({ _id: session._id, graceUntil: null }, { $set: { lastSeenAt: new Date(now), expiresAt } });
    session = { ...session, lastSeenAt: new Date(now), expiresAt };
  }
  return { session, user };
}

function csrfMatches(session, header) {
  if (typeof header !== "string" || header.length !== session.csrfToken.length) return false;
  // Both are base64url; compare their bytes in constant time.
  return timingSafeEqualHex(Buffer.from(header).toString("hex"), Buffer.from(session.csrfToken).toString("hex"));
}

// Signs this browser out (every id it has held, including ones in grace).
async function endSession(req, res) {
  const session = req.session;
  if (session) await Session.deleteMany({ user: session.user, deviceId: session.deviceId });
  else {
    const sid = readSessionId(req);
    if (sid) await Session.deleteOne({ _id: sha256(sid) });
  }
  clearSessionCookies(res);
  clearMfaCookie(res);
}

async function endAllSessions(userId) {
  await Session.deleteMany({ user: userId });
}

// After a security-sensitive change (the caller has already bumped tokenVersion):
// every other browser is signed out and this one gets a fresh session id.
async function restartAfterSecurityChange(req, res, user) {
  const current = req.session;
  await endAllSessions(user._id);
  return startSession(req, res, user, current ? { deviceId: current.deviceId, csrfToken: current.csrfToken } : {});
}

async function listDevices(userId, currentDeviceId) {
  const now = Date.now();
  const rows = await Session.find({ user: userId }).sort({ lastSeenAt: -1 }).lean();
  const byDevice = new Map();
  for (const row of rows) {
    if (new Date(row.expiresAt).getTime() <= now || new Date(row.absoluteExpiresAt).getTime() <= now) continue;
    const known = byDevice.get(row.deviceId);
    if (!known || new Date(row.lastSeenAt) > new Date(known.lastSeenAt)) byDevice.set(row.deviceId, row);
  }
  return [...byDevice.values()]
    .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt))
    .map(row => ({
      id: row.deviceId,
      current: row.deviceId === currentDeviceId,
      signedInAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      userAgent: row.userAgent
    }));
}

async function endDevice(userId, deviceId) {
  const result = await Session.deleteMany({ user: userId, deviceId });
  return result.deletedCount || 0;
}

module.exports = {
  COOKIES,
  cookieSettings,
  IDLE_MS,
  ABSOLUTE_MS,
  ROTATE_AFTER_MS,
  GRACE_MS,
  startSession,
  loadSession,
  csrfMatches,
  endSession,
  endAllSessions,
  endDevice,
  listDevices,
  restartAfterSecurityChange,
  setMfaCookie,
  clearMfaCookie,
  readMfaCookie,
  clearSessionCookies
};
