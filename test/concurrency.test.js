// Races on security limits (Phase 2.5 R-08 and R-10): parallel requests must not
// get more guesses than the limit, and a code must be accepted at most once.
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const speakeasy = require("speakeasy");
const mailer = require("../utils/mailer");
const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });

const { json, client } = helpers;
let fakeDb;
let base;
let close;

before(async () => {
  fakeDb = helpers.installFakeDb();
  ({ base, close } = await helpers.startServer());
});

after(async () => {
  await close();
  fakeDb.restore();
  await require("../services/jobPool").getPool().close();
});

const lastCode = email => [...sent].reverse().find(m => m.to === email).html.match(/>(\d{6})</)[1];
const wrongOf = code => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

async function register(email) {
  const browser = client();
  const res = await json(base, "POST", "/api/register", { email, password: "correct horse 1" }, browser);
  assert.equal(res.status, 201);
  return browser;
}

async function withTwoFactor(email) {
  const token = await register(email);
  await json(base, "POST", "/api/auth/verify-email/send", {}, token);
  await json(base, "POST", "/api/auth/verify-email/confirm", { code: lastCode(email) }, token);
  const { secret } = (await json(base, "GET", "/api/auth/2fa/generate", null, token)).data;
  const on = await json(base, "POST", "/api/auth/2fa/verify", { token: speakeasy.totp({ secret, encoding: "base32" }) }, token);
  assert.equal(on.status, 200, JSON.stringify(on.data));
  // Clear the step used for enabling so the tests can use the current code again.
  fakeDb.updateUser(email, { twoFactorLastStep: 0, twoFactorFailures: 0 });
  // A browser that has passed the password step (pending-2FA cookie only).
  const mfaToken = client();
  const login = await json(base, "POST", "/api/login", { email, password: "correct horse 1" }, mfaToken);
  assert.equal(login.data.requires2FA, true);
  return { secret, mfaToken };
}

describe("password reset under concurrency", () => {
  it("20 parallel wrong guesses: at most 5 are checked, then the code is destroyed", async () => {
    const email = "race-reset@example.com";
    await register(email);
    await json(base, "POST", "/api/reset/send-otp", { email });
    const otp = lastCode(email);
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      json(base, "POST", "/api/reset/verify-reset", { email, otp: wrongOf(otp), newPassword: "new pass 1234", confirmPassword: "new pass 1234" })));
    assert.ok(results.every(r => r.status === 400));
    const user = fakeDb.users().find(u => u.email === email);
    assert.ok(user.otpAttempts <= 5, `attempts recorded: ${user.otpAttempts}`);
    assert.equal(user.resetOTP, null, "code destroyed");
    const late = await json(base, "POST", "/api/reset/verify-reset", { email, otp, newPassword: "new pass 1234", confirmPassword: "new pass 1234" });
    assert.equal(late.status, 400, "the right code no longer works");
  });

  it("the correct code, sent 10 times in parallel, resets the password exactly once", async () => {
    const email = "race-reset-ok@example.com";
    await register(email);
    await json(base, "POST", "/api/reset/send-otp", { email });
    const otp = lastCode(email);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      json(base, "POST", "/api/reset/verify-reset", { email, otp, newPassword: `parallel pass ${i}00`, confirmPassword: `parallel pass ${i}00` })));
    const winners = results.filter(r => r.status === 200);
    assert.equal(winners.length, 1, results.map(r => r.status).join(","));
    const index = results.indexOf(winners[0]);
    assert.equal((await json(base, "POST", "/api/login", { email, password: `parallel pass ${index}00` })).status, 200);
  });

  it("parallel send-otp requests issue a single code", async () => {
    const email = "race-send@example.com";
    await register(email);
    const before = sent.filter(m => m.to === email).length;
    await Promise.all(Array.from({ length: 10 }, () => json(base, "POST", "/api/reset/send-otp", { email })));
    assert.equal(sent.filter(m => m.to === email).length - before, 1);
  });
});

describe("email verification under concurrency", () => {
  it("parallel wrong guesses are capped at 5 and destroy the code", async () => {
    const email = "race-verify@example.com";
    const token = await register(email);
    await json(base, "POST", "/api/auth/verify-email/send", {}, token);
    const code = lastCode(email);
    await Promise.all(Array.from({ length: 15 }, () =>
      json(base, "POST", "/api/auth/verify-email/confirm", { code: wrongOf(code) }, token)));
    const user = fakeDb.users().find(u => u.email === email);
    assert.ok(user.verifyAttempts <= 5);
    assert.equal((await json(base, "POST", "/api/auth/verify-email/confirm", { code }, token)).status, 400);
    assert.notEqual(user.emailVerified, true);
  });
});

describe("2FA sign-in under concurrency", () => {
  it("parallel wrong codes lock 2FA instead of allowing unlimited guesses", async () => {
    const { secret, mfaToken } = await withTwoFactor("race-totp@example.com");
    const right = speakeasy.totp({ secret, encoding: "base32" });
    const wrong = ["000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777", "888888", "999999"]
      .filter(c => !speakeasy.totp.verify({ secret, encoding: "base32", token: c, window: 1 }));
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      json(base, "POST", "/api/2fa/login", { token: wrong[i % wrong.length] }, mfaToken.clone())));
    assert.ok(results.every(r => r.status !== 200));
    const wrongResponses = results.filter(r => r.status === 400).length;
    assert.ok(wrongResponses <= 5, `${wrongResponses} guesses were checked (limit 5)`);
    assert.ok(results.some(r => r.status === 429 && r.data.error.code === "TOTP_LOCKED"));

    // While locked, even the right code is refused.
    const locked = await json(base, "POST", "/api/2fa/login", { token: right }, mfaToken.clone());
    assert.equal(locked.status, 429);
  });

  it("the same valid code sent 10 times in parallel signs in exactly once", async () => {
    const { secret, mfaToken } = await withTwoFactor("race-totp-ok@example.com");
    const code = speakeasy.totp({ secret, encoding: "base32" });
    const results = await Promise.all(Array.from({ length: 10 }, () => json(base, "POST", "/api/2fa/login", { token: code }, mfaToken.clone())));
    assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.status).join(","));
    const user = fakeDb.users().find(u => u.email === "race-totp-ok@example.com");
    // One session from enabling 2FA (that browser) and exactly one from this sign-in.
    assert.equal(fakeDb.sessions().filter(row => String(row.user) === String(user._id)).length, 2);
  });
});
