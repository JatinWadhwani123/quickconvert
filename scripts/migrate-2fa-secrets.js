// One-time migration (Security-2): encrypts 2FA secrets still stored in plaintext.
// Not run automatically. Plaintext secrets are also encrypted on each user's next
// successful 2FA code (utils/totp.js), so this only finishes the job for accounts
// that have not signed in with 2FA since the release.
//
//   node scripts/migrate-2fa-secrets.js --dry-run   counts only, changes nothing
//   node scripts/migrate-2fa-secrets.js             encrypts every plaintext secret
//
// Needs the same MONGO_URI and TWOFA_ENCRYPTION_KEY as the app. It prints counts
// only: never a secret, an e-mail address or a key.
const User = require("../models/user");
const secretBox = require("../utils/secretBox");

const isPlaintext = value => typeof value === "string" && value !== "" && !secretBox.isSealed(value);

// Returns { scanned, plaintext, encrypted, alreadyEncrypted, changedMeanwhile }.
async function migrateTwoFactorSecrets({ dryRun = true } = {}) {
  const users = await User.find({ twoFactorSecret: { $exists: true } });
  const counts = { scanned: users.length, plaintext: 0, encrypted: 0, alreadyEncrypted: 0, changedMeanwhile: 0 };
  for (const user of users) {
    const value = user.twoFactorSecret;
    if (secretBox.isSealed(value)) { counts.alreadyEncrypted++; continue; }
    if (!isPlaintext(value)) continue;
    counts.plaintext++;
    if (dryRun) continue;
    // Compare-and-swap: skipped if the user changed or removed 2FA in the meantime.
    const result = await User.updateOne(
      { _id: user._id, twoFactorSecret: value },
      { $set: { twoFactorSecret: secretBox.seal(value) } }
    );
    if (result.modifiedCount === 1 || result.nModified === 1) counts.encrypted++;
    else counts.changedMeanwhile++;
  }
  return counts;
}

async function main(argv) {
  const unknown = argv.filter(arg => arg !== "--dry-run");
  if (unknown.length) {
    console.error("Usage: node scripts/migrate-2fa-secrets.js [--dry-run]");
    return 2;
  }
  const dryRun = argv.includes("--dry-run");
  const mongoose = require("mongoose");
  const env = require("../config/env");
  mongoose.set("strictQuery", true);
  await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try {
    const counts = await migrateTwoFactorSecrets({ dryRun });
    console.log(JSON.stringify({ dryRun, ...counts }));
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    err => { console.error(`Migration failed: ${err.name}${err.code ? ` (${err.code})` : ""}`); process.exitCode = 1; }
  );
}

module.exports = { migrateTwoFactorSecrets, main };
