const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const env = require("../config/env");

const MFA_TTL = "5m";
const OAUTH_STATE_TTL = "10m";

// Issued after a correct password when 2FA is on. It only unlocks /2fa/login.
function signMfaToken(user) {
  return jwt.sign(
    { id: String(user._id), v: user.tokenVersion || 0, typ: "mfa" },
    env.JWT_SECRET,
    { expiresIn: MFA_TTL }
  );
}

// Contents of the HttpOnly OAuth state cookie: the hash of the random `state` sent
// to Google, and (for "connect Google") the signed-in user and their tokenVersion.
function signOAuthState({ nonceHash, linkUserId, linkVersion }) {
  return jwt.sign(
    { typ: "oauth_state", n: nonceHash, ...(linkUserId ? { link: String(linkUserId), lv: linkVersion || 0 } : {}) },
    env.JWT_SECRET,
    { expiresIn: OAUTH_STATE_TTL }
  );
}

function verifyToken(token, expectedType) {
  const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"] });
  // Every token this app issues names its type. A token without one (the old
  // pre-cookie login format) is never accepted (Security-1).
  if (typeof payload.typ !== "string" || payload.typ !== expectedType) {
    const err = new Error("Wrong token type");
    err.name = "JsonWebTokenError";
    throw err;
  }
  return { ...payload, v: payload.v || 0 };
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

module.exports = {
  signMfaToken,
  signOAuthState,
  verifyToken,
  sha256,
  timingSafeEqualHex
};
