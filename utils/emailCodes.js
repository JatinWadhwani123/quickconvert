// Six-digit codes sent by email (password reset, email verification).
//
// Every state change is a single atomic findOneAndUpdate, so concurrent requests
// cannot get more guesses than allowed: an attempt is reserved (attempts + 1)
// before the code is compared, and a correct code is consumed by a conditional
// update that only one request can win.
const crypto = require("crypto");

const User = require("../models/user");
const { sha256, timingSafeEqualHex } = require("./tokens");

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;            // wrong guesses per code, then it is destroyed
const MAX_CODES_PER_DAY = 10;      // per account, reset + verification together
const DAY_MS = 24 * 60 * 60 * 1000;

const FIELDS = {
  reset: { code: "resetOTP", expiry: "otpExpiry", attempts: "otpAttempts", sentAt: "otpSentAt" },
  verify: { code: "verifyCode", expiry: "verifyExpiry", attempts: "verifyAttempts", sentAt: "verifySentAt" }
};

const below = (field, limit) => ({ $or: [{ [field]: null }, { [field]: { $lt: limit } }] });

// Returns { user, code } or null when throttled (60 s between codes, 10 per day).
async function issueCode(kind, filter) {
  const f = FIELDS[kind];
  const now = Date.now();
  // Open a fresh 24-hour window if the previous one has ended (only one request can).
  await User.updateOne(
    { ...filter, ...below("codeWindowStart", new Date(now - DAY_MS)) },
    { $set: { codeWindowStart: new Date(now), codeWindowCount: 0 } }
  );
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  const user = await User.findOneAndUpdate(
    { ...filter, $and: [below("codeWindowCount", MAX_CODES_PER_DAY), below(f.sentAt, new Date(now - RESEND_MS))] },
    {
      $set: { [f.code]: sha256(code), [f.expiry]: new Date(now + CODE_TTL_MS), [f.attempts]: 0, [f.sentAt]: new Date(now) },
      $inc: { codeWindowCount: 1 }
    },
    { returnDocument: "after" }
  );
  return user ? { user, code } : null;
}

// Reserves one attempt and compares. Returns { user, hash } for a correct code
// (the caller then consumes it with consumeFilter), or null.
async function checkCode(kind, filter, code) {
  const f = FIELDS[kind];
  const user = await User.findOneAndUpdate(
    { ...filter, [f.code]: { $ne: null }, [f.expiry]: { $gt: new Date() }, ...below(f.attempts, MAX_ATTEMPTS) },
    { $inc: { [f.attempts]: 1 } },
    { returnDocument: "after" }
  );
  if (!user) return null;
  const hash = user[f.code];
  if (!timingSafeEqualHex(hash, sha256(code))) {
    if (user[f.attempts] >= MAX_ATTEMPTS) {
      await User.updateOne({ _id: user._id, [f.code]: hash }, { $set: { [f.code]: null, [f.expiry]: null } });
    }
    return null;
  }
  return { user, hash };
}

// Filter + update that consume a checked code exactly once.
function consumeUpdate(kind, userId, hash, extra = {}) {
  const f = FIELDS[kind];
  return {
    filter: { _id: userId, [f.code]: hash },
    update: {
      ...extra,
      $set: { ...(extra.$set || {}), [f.code]: null, [f.expiry]: null, [f.attempts]: 0 }
    }
  };
}

module.exports = { issueCode, checkCode, consumeUpdate, MAX_ATTEMPTS, MAX_CODES_PER_DAY, CODE_TTL_MS };
