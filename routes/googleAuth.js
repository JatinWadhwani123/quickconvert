const crypto = require("crypto");
const express = require("express");
const mongoose = require("mongoose");

const env = require("../config/env");
const User = require("../models/user");
const { passport, configurePassport } = require("../config/passport");
const requireDb = require("../middleware/requireDb");
const authMiddleware = require("../middleware/authMiddleware");
const { authLimiter } = require("../middleware/rateLimiters");
const { signOAuthState, signMfaToken, verifyToken, sha256, timingSafeEqualHex } = require("../utils/tokens");
const sessions = require("../services/sessions");
const { readCookie, cookieOptions } = require("../utils/cookies");
const { badRequest, unavailable } = require("../utils/httpError");

const router = express.Router();

// Google sign-in rules:
//  * The OAuth `state` is a random value whose hash is kept in a short-lived,
//    HttpOnly, SameSite=Lax cookie; the callback is refused unless they match.
//    This stops login CSRF (an attacker's ?code= signing a victim into the
//    attacker's account) and replayed or forged callbacks.
//  * Google identities are matched by Google's account id (googleId), never by the
//    email string alone. An existing QuickConvert account is connected to Google
//    only by its signed-in owner ("Connect Google" in the dashboard), and that
//    request's user is carried in the signed state cookie, so authentication can
//    never be transferred to a different account than the one that started it.

const STATE_COOKIE = "qc_oauth_state";
const STATE_PATH = "/auth/google";
const STATE_TTL_MS = 10 * 60 * 1000;
const AFTER = { returnDocument: "after" };

// OAuth states already used (single-instance memory; they expire within 10 minutes).
const usedCodes = new Map();
function markUsed(jti, expSeconds) {
  const now = Date.now();
  for (const [key, expiry] of usedCodes) if (expiry < now) usedCodes.delete(key);
  if (usedCodes.has(jti)) return false;
  usedCodes.set(jti, expSeconds * 1000);
  return true;
}

function googleIdentity(profile) {
  const entry = profile?.emails?.[0];
  const email = entry?.value?.trim().toLowerCase() || null;
  const verified = entry?.verified === true || entry?.verified === "true" || profile?._json?.email_verified === true;
  const id = profile?.id ? String(profile.id) : null;
  return { id, email: verified ? email : null, name: String(profile?.displayName || "").slice(0, 80) };
}

function authorizeUrl(state) {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.SITE_URL}/auth/google/callback`,
    response_type: "code",
    scope: "openid profile email",
    state,
    prompt: "select_account"
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function startState(res, link = {}) {
  const nonce = crypto.randomBytes(32).toString("base64url");
  res.cookie(STATE_COOKIE, signOAuthState({ nonceHash: sha256(nonce), ...link }), cookieOptions(STATE_PATH, STATE_TTL_MS));
  return nonce;
}

// Reads and clears the state cookie; returns its payload only if it matches ?state=.
function takeState(req, res) {
  const raw = readCookie(req, STATE_COOKIE);
  res.clearCookie(STATE_COOKIE, cookieOptions(STATE_PATH));
  const state = req.query.state;
  if (!raw || typeof state !== "string" || state.length < 20 || state.length > 200) return null;
  try {
    const payload = verifyToken(raw, "oauth_state");
    if (!timingSafeEqualHex(payload.n, sha256(state))) return null;
    // Single use: a captured callback URL + cookie cannot be replayed.
    return markUsed(`state:${payload.n}`, payload.exp) ? payload : null;
  } catch {
    return null;
  }
}

const versionIs = version => (version === 0
  ? { $or: [{ tokenVersion: 0 }, { tokenVersion: null }] }
  : { tokenVersion: version });

// Sign-in (no QuickConvert session). Returns { user } or { error }.
async function signInWithGoogle(google) {
  const linked = await User.findOne({ googleId: google.id });
  if (linked) return { user: linked };
  if (!google.email) return { error: "google_email" };

  const existing = await User.findOne({ email: google.email });
  if (!existing) {
    try {
      const user = await User.create({
        email: google.email, name: google.name, password: "", authProvider: "google", googleId: google.id, emailVerified: true
      });
      return { user };
    } catch (err) {
      if (err?.code === 11000) return { error: "google_link_required" }; // created concurrently
      throw err;
    }
  }

  // Accounts that Google sign-in itself created before Google ids were stored:
  // bind them to this Google id once (and end any sessions issued before).
  if (existing.authProvider === "google" && !existing.googleId) {
    const bound = await User.findOneAndUpdate(
      { _id: existing._id, authProvider: "google", googleId: null },
      { $set: { googleId: google.id, emailVerified: true }, $inc: { tokenVersion: 1 } },
      AFTER
    );
    if (bound) return { user: bound };
  }

  // Never link by matching email strings: the owner must sign in and connect Google.
  return { error: existing.googleId ? "google_mismatch" : "google_link_required" };
}

// "Connect Google" for a signed-in user (identified by the signed state cookie).
async function linkGoogleAccount(userId, version, google) {
  const owner = await User.findOne({ googleId: google.id });
  if (owner) return String(owner._id) === String(userId) ? "linked" : "in_use";

  const user = await User.findById(userId);
  if (!user || (user.tokenVersion || 0) !== version) return "expired";
  if (user.googleId) return "mismatch";

  const set = { googleId: google.id };
  // Google has verified this mailbox; if it is the account's address, it is verified too.
  if (google.email && google.email === user.email) set.emailVerified = true;
  try {
    const updated = await User.findOneAndUpdate(
      { _id: user._id, googleId: null, ...versionIs(version) },
      { $set: set },
      AFTER
    );
    return updated ? "linked" : "expired";
  } catch (err) {
    if (err?.code === 11000) return "in_use";
    throw err;
  }
}

router.get("/auth/google", (req, res) => {
  if (!configurePassport()) return res.redirect("/login?error=google_unavailable");
  res.redirect(authorizeUrl(startState(res)));
});

// Starts "Connect Google" for the signed-in user. Returns the Google URL; the
// response also sets the state cookie that ties the callback to this user.
router.post("/api/auth/google/link", authLimiter, requireDb, authMiddleware, (req, res) => {
  if (!configurePassport()) throw unavailable("Google sign-in is not available right now.", "GOOGLE_UNAVAILABLE");
  if (req.account.googleId) throw badRequest("A Google account is already connected.", "GOOGLE_ALREADY_LINKED");
  const state = startState(res, { linkUserId: req.account._id, linkVersion: req.account.tokenVersion || 0 });
  res.json({ url: authorizeUrl(state) });
});

// The browser navigates here (Google's redirect back), so every outcome is a redirect to
// a page that explains it, never a JSON error body. Unexpected errors are logged (name,
// code and index key pattern only: an E11000 message can contain document values).
router.get("/auth/google/callback", (req, res, next) => {
  if (!configurePassport()) return res.redirect("/login?error=google_unavailable");
  const state = takeState(req, res);
  if (!state) return res.redirect("/login?error=google_state");

  const linking = Boolean(state.link);
  const fail = code => res.redirect(linking ? `/dashboard?google=${code}` : `/login?error=${code}`);
  // Accounts need the database; without it, say so instead of a JSON 503.
  if (mongoose.connection.readyState !== 1) return fail(linking ? "failed" : "google_unavailable");
  if (req.query.error) return fail(linking ? "cancelled" : "google_cancelled");
  if (typeof req.query.code !== "string" || !req.query.code || req.query.code.length > 2048) {
    return fail(linking ? "failed" : "google_failed");
  }

  passport.authenticate("google", { session: false }, async (err, profile) => {
    try {
      const google = googleIdentity(profile);
      if (err || !google.id) return fail(linking ? "failed" : "google_failed");

      if (linking) return res.redirect(`/dashboard?google=${await linkGoogleAccount(state.link, state.lv || 0, google)}`);

      const outcome = await signInWithGoogle(google);
      if (outcome.error) return fail(outcome.error);
      // Google proves the identity; 2FA, when enabled, is still required.
      if (outcome.user.twoFactorEnabled) {
        sessions.setMfaCookie(res, signMfaToken(outcome.user));
        return res.redirect("/login?mfa=1");
      }
      // The session is set directly as an HttpOnly cookie: no credential ever
      // appears in a URL, the page or browser storage.
      await sessions.startSession(req, res, outcome.user);
      return res.redirect("/auth-success.html");
    } catch (error) {
      req.log?.error({ err: { name: error?.name, code: error?.code, codeName: error?.codeName, keyPattern: error?.keyPattern } },
        "Google sign-in failed unexpectedly");
      if (res.headersSent) return next(error);
      return fail(linking ? "failed" : "google_failed");
    }
  })(req, res, next);
});

module.exports = router;
module.exports.signInWithGoogle = signInWithGoogle;
module.exports.linkGoogleAccount = linkGoogleAccount;
module.exports.googleIdentity = googleIdentity;
module.exports.STATE_COOKIE = STATE_COOKIE;
module.exports.googleEnabled = () => env.googleAuthEnabled;
