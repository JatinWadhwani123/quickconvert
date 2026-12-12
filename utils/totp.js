// TOTP checks that stay correct under concurrent requests.
//
//  * Attempts are reserved atomically ($inc) before the code is compared, so N
//    parallel guesses cannot all slip under the limit. More than MAX_FAILURES
//    failures in a row lock 2FA checks for LOCK_MS.
//  * A correct code is accepted only by the request that atomically advances
//    twoFactorLastStep, so the same code can never be used twice (no replay race).
const speakeasy = require("speakeasy");

const User = require("../models/user");
const { HttpError } = require("./httpError");
const secretBox = require("./secretBox");

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

// The stored secret cannot be decrypted (wrong key configured, or damaged data).
// Nothing about the secret or the key is logged or returned.
function unavailable() {
  return new HttpError(503, "Two-factor sign-in is temporarily unavailable. Please try again later.", "TWOFA_UNAVAILABLE");
}

function locked() {
  return new HttpError(429, "Too many incorrect codes. Two-factor sign-in is locked for 15 minutes.", "TOTP_LOCKED");
}

// Returns the updated user when `code` is valid and unused, otherwise null.
// Throws TOTP_LOCKED while the account is locked.
async function verifyTotp(userId, code) {
  const now = Date.now();
  const reserved = await User.findOneAndUpdate(
    { _id: userId, $or: [{ twoFactorLockedUntil: null }, { twoFactorLockedUntil: { $lte: new Date(now) } }] },
    { $inc: { twoFactorFailures: 1 } },
    { returnDocument: "after" }
  );
  if (!reserved) throw locked();
  if (reserved.twoFactorFailures > MAX_FAILURES) {
    await User.updateOne({ _id: userId }, { $set: { twoFactorLockedUntil: new Date(now + LOCK_MS), twoFactorFailures: 0 } });
    throw locked();
  }
  if (!reserved.twoFactorSecret || !/^\d{6}$/.test(String(code || ""))) return null;

  let secret;
  try {
    secret = secretBox.open(reserved.twoFactorSecret);
  } catch {
    // A server fault, not a wrong guess: give the reserved attempt back.
    await User.updateOne({ _id: userId }, { $inc: { twoFactorFailures: -1 } });
    throw unavailable();
  }
  const match = speakeasy.totp.verifyDelta({ secret, encoding: "base32", token: code, window: 1 });
  if (!match) return null;
  const step = Math.floor(now / 1000 / 30) + match.delta;

  return User.findOneAndUpdate(
    { _id: userId, twoFactorSecret: reserved.twoFactorSecret, $or: [{ twoFactorLastStep: null }, { twoFactorLastStep: { $lt: step } }] },
    {
      $set: {
        twoFactorLastStep: step,
        twoFactorFailures: 0,
        // A plaintext secret from before Security-2 is encrypted on first use.
        ...(secretBox.isSealed(reserved.twoFactorSecret) ? {} : { twoFactorSecret: secretBox.seal(secret) })
      }
    },
    { returnDocument: "after" }
  );
}

module.exports = { verifyTotp, MAX_FAILURES, LOCK_MS };
