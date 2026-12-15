// Integration tests against a REAL MongoDB (Phase 2.7 part 3). Everything else in
// the suite uses the in-memory stand-in from helpers.js; these prove the atomic
// updates, unique indexes and TTL index behave the same on the real server.
//
// Skipped unless QC_TEST_MONGO_URI names a dedicated test database, e.g.
//   QC_TEST_MONGO_URI=mongodb://127.0.0.1:27017/quickconvert_test npm test
// Safety guards (the suite refuses to run otherwise):
//   * it must be a local mongod (127.0.0.1 or localhost), never an SRV/cluster address;
//   * the database name must contain "test";
//   * it must not be MONGO_URI from the environment (test/mongoGate.js; .env is never read);
//   * the database is DROPPED before and after the run, so never point this at
//     a database holding anything you want to keep.
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");

// Captured before helpers.js replaces MONGO_URI with a dummy value for the suite.
const ENV_MONGO_URI = process.env.MONGO_URI || "";
const { refusal, databaseName } = require("./mongoGate");
const helpers = require("./helpers");
const mongoose = require("mongoose");
const speakeasy = require("speakeasy");
const mailer = require("../utils/mailer");

const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });

const TEST_URI = process.env.QC_TEST_MONGO_URI || "";


const skip = refusal(TEST_URI, ENV_MONGO_URI);
const { json, client } = helpers;

describe("real MongoDB", { skip: skip || false }, () => {
  let base;
  let close;
  const User = require("../models/user");
  const Team = require("../models/team");
  const Session = require("../models/session");

  before(async () => {
    // The in-memory stand-in (helpers.installFakeDb) replaces these methods; it must
    // not be active here, or nothing below would touch the real server.
    assert.equal(User.findOne, mongoose.Model.findOne, "the in-memory stand-in is installed");
    assert.equal(User.prototype.save, mongoose.Model.prototype.save, "the in-memory stand-in is installed");
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 10_000 });
    assert.equal(mongoose.connection.db.databaseName, databaseName(TEST_URI));
    await mongoose.connection.db.dropDatabase();
    await Promise.all([User.syncIndexes(), Team.syncIndexes(), Session.syncIndexes()]);
    ({ base, close } = await helpers.startServer());
  });

  after(async () => {
    await close?.();
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    }
    await require("../services/jobPool").getPool().close();
  });

  it("talks to the real server: a registration is visible through the native driver", async () => {
    const address = `driver-check-${Date.now()}@example.com`;
    const res = await json(base, "POST", "/api/register", { email: address, password: "correct horse 1" }, client());
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const raw = mongoose.connection.db; // MongoDB's own driver, bypassing Mongoose models
    assert.equal(await raw.collection("users").countDocuments({ email: address }), 1);
    assert.equal(await raw.collection("sessions").countDocuments(), 1, "the session row is stored on the server");
    const info = await raw.admin().command({ buildInfo: 1 });
    assert.match(info.version, /^\d+\./);
  });

  const lastCode = email => [...sent].reverse().find(m => m.to === email).html.match(/>(\d{6})</)[1];
  const wrongOf = code => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
  let n = 0;
  const email = label => `${label}-${++n}@example.com`;

  async function register(address) {
    const browser = client();
    const res = await json(base, "POST", "/api/register", { email: address, password: "correct horse 1" }, browser);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return browser;
  }

  async function verify(browser, address) {
    await json(base, "POST", "/api/auth/verify-email/send", {}, browser);
    const res = await json(base, "POST", "/api/auth/verify-email/confirm", { code: lastCode(address) }, browser);
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }

  it("has the unique and TTL indexes the code relies on", async () => {
    const userIndexes = await User.collection.indexes();
    assert.ok(userIndexes.some(i => i.key.email === 1 && i.unique), "unique email");
    assert.ok(userIndexes.some(i => i.key.googleId === 1 && i.unique && i.sparse), "unique sparse googleId");
    const sessionIndexes = await Session.collection.indexes();
    assert.ok(sessionIndexes.some(i => i.key.expiresAt === 1 && i.expireAfterSeconds === 0), "TTL on expiresAt");
  });

  // Stage 5.2c: the 2026-12-14 outage on a real server. Production's sessions collection had
  // a legacy UNIQUE index on tokenHash; rows without tokenHash all count as null, so only
  // one session could exist. utils/indexCheck.js must report it (and a non-TTL expiresAt_1).
  it("reproduces the legacy unique tokenHash outage, and the startup index check reports it", async () => {
    const { runIndexCheck } = require("../utils/indexCheck");
    const models = [User, Team, Session];
    const clean = await runIndexCheck({ models });
    assert.equal(clean.status, "ok", JSON.stringify(clean.findings));

    await Session.deleteMany({});
    await Session.collection.createIndex({ tokenHash: 1 }, { unique: true, name: "tokenHash_1" });
    const address = email("legacy");
    try {
      await register(address); // the first session takes the one "null" slot
      const second = await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, client());
      assert.equal(second.status, 500, "a second sign-in fails with E11000, as in production");
      assert.equal(await Session.countDocuments(), 1);

      const found = await runIndexCheck({ models });
      assert.equal(found.status, "mismatch");
      assert.deepEqual(found.findings, [{ collection: "sessions", kind: "unexpected", name: "tokenHash_1", key: { tokenHash: 1 }, unique: true }]);
    } finally {
      await Session.collection.dropIndex("tokenHash_1");
    }

    for (let i = 0; i < 2; i += 1) {
      const again = await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, client());
      assert.equal(again.status, 200, "sign-in works once the index is gone");
    }
    assert.equal((await runIndexCheck({ models })).status, "ok");
  });

  it("the index check reports an expiresAt_1 index without TTL as an options mismatch", async () => {
    const { runIndexCheck } = require("../utils/indexCheck");
    await Session.collection.dropIndex("expiresAt_1");
    await Session.collection.createIndex({ expiresAt: 1 }, { name: "expiresAt_1" });
    try {
      const found = await runIndexCheck({ models: [Session] });
      assert.deepEqual(found.findings, [{ collection: "sessions", kind: "options", name: "expiresAt_1", key: { expiresAt: 1 }, expected: { expireAfterSeconds: 0 }, actual: { expireAfterSeconds: null } }]);
    } finally {
      await Session.collection.dropIndex("expiresAt_1");
      await Session.collection.createIndex({ expiresAt: 1 }, { name: "expiresAt_1", expireAfterSeconds: 0 });
    }
    assert.equal((await runIndexCheck({ models: [Session] })).status, "ok");
  });

  it("password reset: 20 parallel wrong guesses check at most 5 and destroy the code", async () => {
    const address = email("reset");
    await register(address);
    await json(base, "POST", "/api/reset/send-otp", { email: address });
    const otp = lastCode(address);
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      json(base, "POST", "/api/reset/verify-reset", { email: address, otp: wrongOf(otp), newPassword: "new pass 1234", confirmPassword: "new pass 1234" })));
    assert.ok(results.every(r => r.status === 400));
    const user = await User.findOne({ email: address }).lean();
    assert.ok(user.otpAttempts <= 5, `attempts ${user.otpAttempts}`);
    assert.equal(user.resetOTP, null);
    assert.equal((await json(base, "POST", "/api/reset/verify-reset", { email: address, otp, newPassword: "new pass 1234", confirmPassword: "new pass 1234" })).status, 400);
  });

  it("password reset: the right code sent 10 times in parallel works exactly once and ends every session", async () => {
    const address = email("reset-ok");
    const browser = await register(address);
    await json(base, "POST", "/api/reset/send-otp", { email: address });
    const otp = lastCode(address);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      json(base, "POST", "/api/reset/verify-reset", { email: address, otp, newPassword: `parallel pass ${i}00`, confirmPassword: `parallel pass ${i}00` })));
    assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.status).join(","));
    const user = await User.findOne({ email: address });
    assert.equal(await Session.countDocuments({ user: user._id }), 0, "session rows deleted");
    assert.equal((await json(base, "GET", "/api/me", null, browser)).status, 401);
  });

  // Stage 7.3: the whole reset round trip on the real database. Before this, only the
  // simulated database checked that the new password signs in after a reset.
  it("password reset: the new password signs in, the old one no longer does, and a mismatch changes nothing", async () => {
    const address = email("reset-login");
    await register(address);
    await json(base, "POST", "/api/reset/send-otp", { email: address });
    const otp = lastCode(address);

    const mismatch = await json(base, "POST", "/api/reset/verify-reset", { email: address, otp, newPassword: "fresh pass 2026", confirmPassword: "fresh pass 2027" });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.data.error.code, "PASSWORD_MISMATCH");
    const untouched = await User.findOne({ email: address }).lean();
    assert.ok(untouched.resetOTP, "a mismatch does not consume the code");
    assert.equal(untouched.otpAttempts || 0, 0, "a mismatch does not use up an attempt");
    assert.equal((await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, client())).status, 200, "old password still works after a mismatch");

    const ok = await json(base, "POST", "/api/reset/verify-reset", { email: address, otp, newPassword: "fresh pass 2026", confirmPassword: "fresh pass 2026" });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const fresh = await json(base, "POST", "/api/login", { email: address, password: "fresh pass 2026" }, client());
    assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
    const old = await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, client());
    assert.equal(old.status, 400);
    assert.equal(old.data.error.code, "INVALID_CREDENTIALS");
    const after = await User.findOne({ email: address }).lean();
    assert.equal(after.resetOTP, null, "the code is used up");
  });

  it("email verification codes are single use under parallel requests", async () => {
    const address = email("verify");
    const browser = await register(address);
    await json(base, "POST", "/api/auth/verify-email/send", {}, browser);
    const code = lastCode(address);
    const results = await Promise.all(Array.from({ length: 10 }, () => json(base, "POST", "/api/auth/verify-email/confirm", { code }, browser.clone())));
    // One request consumes the code; the rest see "already verified" or a used code.
    assert.equal(results.filter(r => r.status === 200 && r.data.msg === "Email address verified.").length, 1, results.map(r => `${r.status}:${r.data?.msg || r.data?.error?.code}`).join(","));
    const user = await User.findOne({ email: address }).lean();
    assert.equal(user.emailVerified, true);
    assert.equal(user.verifyCode, null);
  });

  it("2FA: parallel wrong codes are capped at 5, and one valid code signs in exactly once", async () => {
    const address = email("totp");
    const browser = await register(address);
    await verify(browser, address);
    const { secret } = (await json(base, "GET", "/api/auth/2fa/generate", null, browser)).data;
    assert.equal((await json(base, "POST", "/api/auth/2fa/verify", { token: speakeasy.totp({ secret, encoding: "base32" }) }, browser)).status, 200);
    await User.updateOne({ email: address }, { $set: { twoFactorLastStep: 0 } });

    const pending = client();
    await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, pending);
    const code = speakeasy.totp({ secret, encoding: "base32" });
    const wins = await Promise.all(Array.from({ length: 10 }, () => json(base, "POST", "/api/2fa/login", { token: code }, pending.clone())));
    assert.equal(wins.filter(r => r.status === 200).length, 1, wins.map(r => r.status).join(","));

    const user = await User.findOne({ email: address });
    await User.updateOne({ _id: user._id }, { $set: { twoFactorFailures: 0, twoFactorLockedUntil: null } });
    const wrong = ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777", "888888", "999999"]
      .filter(c => !speakeasy.totp.verify({ secret, encoding: "base32", token: c, window: 1 }));
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => json(base, "POST", "/api/2fa/login", { token: wrong[i % wrong.length] }, pending.clone())));
    assert.ok(results.every(r => r.status !== 200));
    assert.ok(results.filter(r => r.status === 400).length <= 5);
    assert.ok(results.some(r => r.status === 429));
  });

  it("sessions: logout, log out everywhere and session rotation use real rows", async () => {
    const address = email("sessions");
    const laptop = await register(address);
    const phone = client();
    await json(base, "POST", "/api/login", { email: address, password: "correct horse 1" }, phone);
    const user = await User.findOne({ email: address });
    assert.equal(await Session.countDocuments({ user: user._id }), 2);

    // Rotation race: 8 parallel requests on a session due for rotation → one new id.
    const crypto = require("crypto");
    const hash = crypto.createHash("sha256").update(phone.cookies.get("qc_sid")).digest("hex");
    await Session.updateOne({ _id: hash }, { $set: { issuedAt: new Date(Date.now() - 25 * 3600 * 1000) } });
    const tabs = await Promise.all(Array.from({ length: 8 }, () => json(base, "GET", "/api/me", null, phone.clone())));
    assert.ok(tabs.every(r => r.status === 200));
    const device = (await Session.findById(hash).lean()).deviceId;
    assert.equal(await Session.countDocuments({ deviceId: device }), 2, "old id in grace + exactly one new id");

    await json(base, "POST", "/api/auth/logout", undefined, phone);
    assert.equal(await Session.countDocuments({ deviceId: device }), 0, "every id of that browser deleted");
    assert.equal((await json(base, "GET", "/api/me", null, laptop)).status, 200);
    await json(base, "POST", "/api/auth/logout-all", {}, laptop);
    assert.equal(await Session.countDocuments({ user: user._id }), 0);
    assert.equal((await json(base, "GET", "/api/me", null, laptop)).status, 401);
  });

  it("Google: one Google id can be linked to only one account, even in parallel", async () => {
    const { linkGoogleAccount, signInWithGoogle } = require("../routes/googleAuth");
    const a = await User.create({ email: email("ga"), password: "x" });
    const b = await User.create({ email: email("gb"), password: "x" });
    const google = { id: "g-race", email: "race@gmail.com", name: "Race" };
    const outcomes = await Promise.all([linkGoogleAccount(a._id, 0, google), linkGoogleAccount(b._id, 0, google)]);
    assert.deepEqual(outcomes.sort(), ["in_use", "linked"], outcomes.join(","));
    assert.equal(await User.countDocuments({ googleId: "g-race" }), 1);

    // Two first-time Google sign-ins for the same new address at once: one account.
    const fresh = { id: "g-fresh", email: "fresh-google@gmail.com", name: "Fresh" };
    const signIns = await Promise.all(Array.from({ length: 5 }, () => signInWithGoogle(fresh)));
    assert.equal(await User.countDocuments({ email: "fresh-google@gmail.com" }), 1);
    assert.ok(signIns.every(r => r.user || r.error === "google_link_required"), JSON.stringify(signIns.map(r => r.error || "ok")));

    // A Google id never attaches to a local account by matching email.
    const local = await User.create({ email: "local-google@gmail.com", password: "hash" });
    assert.deepEqual(await signInWithGoogle({ id: "g-local", email: "local-google@gmail.com", name: "" }), { error: "google_link_required" });
    assert.equal((await User.findById(local._id).lean()).googleId, undefined);
  });

  it("team invites: parallel joins consume the invite once and add the member once", async () => {
    const ownerAddress = email("owner");
    const memberAddress = email("member");
    const owner = await register(ownerAddress);
    const member = await register(memberAddress);
    await verify(member, memberAddress);
    const team = await json(base, "POST", "/api/team/create", { name: "Race team" }, owner);
    const invite = await json(base, "POST", "/api/team/invite", { teamId: team.data._id, email: memberAddress }, owner);
    const token = invite.data.inviteLink.split("token=")[1];

    const results = await Promise.all(Array.from({ length: 8 }, () => json(base, "POST", "/api/team/join", { token }, member.clone())));
    assert.ok(results.every(r => r.status === 200 || r.status === 400), results.map(r => r.status).join(","));
    assert.equal(results.filter(r => r.status === 200).length, 1, "the invite is single use");
    const stored = await Team.findById(team.data._id).lean();
    assert.equal(stored.members.filter(id => String(id) === String(stored.members[1])).length, 1, "member added once");
    assert.equal(stored.members.length, 2);
    assert.equal(stored.invites.length, 0);
  });
});

