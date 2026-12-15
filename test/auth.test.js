const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const speakeasy = require("speakeasy");

// Mock email before the routes capture sendMail.
const mailer = require("../utils/mailer");
const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });

const { json, client } = helpers;
let fakeDb;
let base;
let close;

const totpAt = (secret, offsetSteps = 0) => speakeasy.totp({ secret, encoding: "base32", time: Math.floor(Date.now() / 1000) + offsetSteps * 30 });

before(async () => {
  fakeDb = helpers.installFakeDb();
  ({ base, close } = await helpers.startServer());
});

after(async () => {
  await close();
  fakeDb.restore();
  await require("../services/jobPool").getPool().close();
});

// Returns a signed-in browser (cookie jar + CSRF token).
async function registerAndLogin(email, password = "correct horse 1") {
  const browser = client();
  const res = await json(base, "POST", "/api/register", { email, password }, browser);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.token, undefined, "no token in the response body");
  return browser;
}

async function login(email, password = "correct horse 1") {
  const browser = client();
  const res = await json(base, "POST", "/api/login", { email, password }, browser);
  return { browser, res };
}

const lastCode = to => {
  const message = [...sent].reverse().find(item => !to || item.to === to);
  return message.html.match(/>(\d{6})</)[1];
};

// Proves mailbox ownership through the real /verify-email endpoints.
async function verifyEmail(token, email) {
  const send = await json(base, "POST", "/api/auth/verify-email/send", {}, token);
  assert.equal(send.status, 200, JSON.stringify(send.data));
  const confirm = await json(base, "POST", "/api/auth/verify-email/confirm", { code: lastCode(email) }, token);
  assert.equal(confirm.status, 200, JSON.stringify(confirm.data));
}

async function enable2fa(email) {
  const token = await registerAndLogin(email);
  await verifyEmail(token, email);
  const { secret } = (await json(base, "GET", "/api/auth/2fa/generate", null, token)).data;
  const verify = await json(base, "POST", "/api/auth/2fa/verify", { token: totpAt(secret) }, token);
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
  return { token, secret };
}

describe("registration and login", () => {
  it("registers, logs in and reads the profile", async () => {
    const token = await registerAndLogin("Alice@Example.com");
    const me = await json(base, "GET", "/api/me", null, token);
    assert.equal(me.status, 200);
    assert.equal(me.data.email, "alice@example.com");
    assert.equal(me.data.password, undefined, "never expose the hash");
    assert.equal(me.data.twoFactorSecret, undefined);

    const { res: again } = await login("alice@example.com");
    assert.equal(again.status, 200);
    assert.equal(again.data.signedIn, true);
    assert.equal(again.data.token, undefined);
    assert.ok(again.data.csrfToken);
  });

  it("returns clear errors", async () => {
    assert.equal((await json(base, "POST", "/api/register", { email: "alice@example.com", password: "another pass 1" })).status, 409);
    const weak = await json(base, "POST", "/api/register", { email: "b@example.com", password: "short" });
    assert.equal(weak.status, 400);
    assert.match(weak.data.error.message, /at least 8/);
    assert.equal((await json(base, "POST", "/api/login", { email: "alice@example.com", password: "wrong" })).data.error.code, "INVALID_CREDENTIALS");
    assert.equal((await json(base, "GET", "/api/me")).status, 401);
    assert.equal((await json(base, "GET", "/api/me", null, "garbage")).status, 401);
    const bogus = client();
    bogus.cookies.set("qc_sid", "x".repeat(43));
    assert.equal((await json(base, "GET", "/api/me", null, bogus)).status, 401);
  });

  it("rejects malformed JSON with 400, not 500", async () => {
    const res = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base, "X-CSRF-Token": "none" }, body: "{bad" });
    assert.equal(res.status, 400);
  });

  it("updates and clears the profile name", async () => {
    const token = await registerAndLogin("names@example.com");
    assert.equal((await json(base, "PUT", "/api/auth/update", { name: "Asha" }, token)).data.name, "Asha");
    assert.equal((await json(base, "PUT", "/api/auth/update", { name: "" }, token)).data.name, "");
  });
});

describe("session revocation", () => {
  it("changing the password signs out other sessions", async () => {
    const current = await registerAndLogin("carol@example.com");
    const { browser: other } = await login("carol@example.com");
    const oldCookie = current.clone();
    const res = await json(base, "POST", "/api/auth/change-password", { currentPassword: "correct horse 1", newPassword: "brand new pass 2" }, current);
    assert.equal(res.status, 200);
    assert.equal((await json(base, "GET", "/api/me", null, other)).status, 401, "other device signed out");
    assert.equal((await json(base, "GET", "/api/me", null, oldCookie)).status, 401, "old session id of this browser revoked");
    assert.equal((await json(base, "GET", "/api/me", null, current)).status, 200, "this browser got a new session");
  });

  it("log out everywhere revokes the token", async () => {
    const token = await registerAndLogin("dave@example.com");
    const { browser: other } = await login("dave@example.com");
    const saved = token.clone();
    assert.equal((await json(base, "POST", "/api/auth/logout-all", {}, token)).status, 200);
    assert.equal((await json(base, "GET", "/api/me", null, saved)).status, 401);
    assert.equal((await json(base, "GET", "/api/me", null, other)).status, 401);
    assert.equal(fakeDb.sessions().filter(row => fakeDb.users().find(u => u.email === "dave@example.com" && String(u._id) === String(row.user))).length, 0);
  });
});

describe("two-factor authentication", () => {
  it("cannot be turned on before the email address is verified (pre-registration lockout)", async () => {
    // An attacker registers someone else's address; without the mailbox they can
    // never verify it, so they can never bind 2FA to their own authenticator.
    const token = await registerAndLogin("victim-2fa@example.com", "attacker pass 1");
    const setup = await json(base, "GET", "/api/auth/2fa/generate", null, token);
    assert.equal(setup.status, 403);
    assert.equal(setup.data.error.code, "EMAIL_NOT_VERIFIED");
    assert.equal((await json(base, "POST", "/api/auth/2fa/verify", { token: "123456" }, token)).status, 400);
  });

  it("requires the password step and blocks code replay", async () => {
    const token = await registerAndLogin("erin@example.com");
    await verifyEmail(token, "erin@example.com");
    const setup = await json(base, "GET", "/api/auth/2fa/generate", null, token);
    assert.equal(setup.status, 200);
    assert.match(setup.data.qr, /^data:image\/png;base64,/);
    const { secret } = setup.data;

    const verify = await json(base, "POST", "/api/auth/2fa/verify", { token: totpAt(secret) }, token);
    assert.equal(verify.status, 200);
    assert.equal((await json(base, "GET", "/api/me", null, token)).status, 200, "this browser stays signed in");

    const { browser, res: first } = await login("erin@example.com");
    assert.equal(first.data.requires2FA, true);
    assert.equal(first.data.userId, undefined, "no user id leaked");
    assert.equal(first.data.mfaToken, undefined, "the pending-2FA proof is an HttpOnly cookie, not page data");
    const mfaCookie = first.cookies.find(c => c.name === "qc_mfa");
    assert.ok(mfaCookie && mfaCookie.attrs.httponly, "HttpOnly pending-2FA cookie");
    assert.equal((await json(base, "GET", "/api/me", null, browser)).status, 401, "password alone does not sign in");

    // The old bypass (userId + code, no password step) no longer exists.
    const users = fakeDb.users();
    const erin = users.find(u => u.email === "erin@example.com");
    const bypass = await json(base, "POST", "/api/2fa/login", { userId: String(erin._id), token: totpAt(secret, 1) });
    assert.equal(bypass.status, 401, "no proof of the password step");

    // A session cookie cannot stand in for the pending-2FA cookie.
    assert.equal((await json(base, "POST", "/api/2fa/login", { token: totpAt(secret, 1) }, token.clone())).status, 401);
    // Nor can the old body field.
    assert.equal((await json(base, "POST", "/api/2fa/login", { mfaToken: browser.cookies.get("qc_mfa"), token: totpAt(secret, 1) })).status, 401, "the token is only accepted from the HttpOnly cookie");

    const code = totpAt(secret, 1);
    const pending = browser.clone();
    const second = await json(base, "POST", "/api/2fa/login", { token: code }, browser);
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.signedIn, true);
    assert.ok(!browser.cookies.has("qc_mfa"), "pending-2FA cookie cleared");
    assert.equal((await json(base, "GET", "/api/me", null, browser)).status, 200);

    const replay = await json(base, "POST", "/api/2fa/login", { token: code }, pending);
    assert.equal(replay.status, 400, "same code cannot be used twice");
  });

  it("turning 2FA off needs a code or the password", async () => {
    const { token: session } = await enable2fa("frank@example.com");

    assert.equal((await json(base, "POST", "/api/auth/2fa/disable", {}, session)).status, 400);
    assert.equal((await json(base, "GET", "/api/auth/2fa/generate", null, session)).status, 400, "cannot silently replace an active secret");
    const off = await json(base, "POST", "/api/auth/2fa/disable", { password: "correct horse 1" }, session);
    assert.equal(off.status, 200);
  });
});

describe("password reset", () => {
  const lastOtp = () => lastCode();

  it("resets with the emailed code and revokes old sessions", async () => {
    const oldToken = await registerAndLogin("gina@example.com");
    const { browser: other } = await login("gina@example.com");
    const before = sent.length;
    assert.equal((await json(base, "POST", "/api/reset/send-otp", { email: "gina@example.com" })).status, 200);
    assert.equal(sent.length, before + 1);
    assert.equal(sent[sent.length - 1].to, "gina@example.com");

    const res = await json(base, "POST", "/api/reset/verify-reset", { email: "gina@example.com", otp: lastOtp(), newPassword: "reset pass 123", confirmPassword: "reset pass 123" });
    assert.equal(res.status, 200);
    assert.equal((await json(base, "GET", "/api/me", null, oldToken)).status, 401);
    assert.equal((await json(base, "GET", "/api/me", null, other)).status, 401);
    const gina = fakeDb.users().find(u => u.email === "gina@example.com");
    assert.equal(fakeDb.sessions().filter(row => String(row.user) === String(gina._id)).length, 0, "session rows deleted");
    assert.equal((await login("gina@example.com", "reset pass 123")).res.status, 200);
  });

  it("does not reveal whether an account exists, and throttles resends", async () => {
    const before = sent.length;
    const unknown = await json(base, "POST", "/api/reset/send-otp", { email: "nobody@example.com" });
    assert.equal(unknown.status, 200);
    assert.equal(sent.length, before);

    await registerAndLogin("hank@example.com");
    await json(base, "POST", "/api/reset/send-otp", { email: "hank@example.com" });
    await json(base, "POST", "/api/reset/send-otp", { email: "hank@example.com" });
    assert.equal(sent.length, before + 1, "second request within a minute does not issue a new code");
  });

  it("destroys the code after 5 wrong guesses", async () => {
    await registerAndLogin("ivy@example.com");
    await json(base, "POST", "/api/reset/send-otp", { email: "ivy@example.com" });
    const otp = lastOtp();
    const wrong = otp === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await json(base, "POST", "/api/reset/verify-reset", { email: "ivy@example.com", otp: wrong, newPassword: "new pass 1234", confirmPassword: "new pass 1234" })).status, 400);
    }
    const res = await json(base, "POST", "/api/reset/verify-reset", { email: "ivy@example.com", otp, newPassword: "new pass 1234", confirmPassword: "new pass 1234" });
    assert.equal(res.status, 400, "correct code no longer works after lockout");
  });

  // Stage 7.3: the new password is typed twice; the server checks both are present and equal.
  it("requires the confirmation: missing or different saves nothing and keeps the code usable", async () => {
    await registerAndLogin("jill@example.com");
    await json(base, "POST", "/api/reset/send-otp", { email: "jill@example.com" });
    const otp = lastOtp();
    const missing = await json(base, "POST", "/api/reset/verify-reset", { email: "jill@example.com", otp, newPassword: "new pass 1234" });
    assert.equal(missing.status, 400);
    assert.equal(missing.data.error.code, "CONFIRM_REQUIRED");
    assert.equal(missing.data.error.message, "Confirm your new password.");
    const different = await json(base, "POST", "/api/reset/verify-reset", { email: "jill@example.com", otp, newPassword: "new pass 1234", confirmPassword: "new pass 1235" });
    assert.equal(different.status, 400);
    assert.equal(different.data.error.code, "PASSWORD_MISMATCH");
    assert.equal(different.data.error.message, "The two passwords don't match. Type the same new password in both boxes.");
    // Nothing changed: the old password still signs in, and the same code still works once.
    assert.equal((await login("jill@example.com")).res.status, 200);
    const user = fakeDb.users().find(u => u.email === "jill@example.com");
    assert.equal(user.otpAttempts || 0, 0, "a mismatch does not use up a code attempt");
    const ok = await json(base, "POST", "/api/reset/verify-reset", { email: "jill@example.com", otp, newPassword: "new pass 1234", confirmPassword: "new pass 1234" });
    assert.equal(ok.status, 200);
    assert.equal((await login("jill@example.com", "new pass 1234")).res.status, 200);
    assert.equal((await login("jill@example.com")).res.status, 400, "the old password no longer works");
  });
});

describe("teams", () => {
  it("binds invites to the invited email", async () => {
    const owner = await registerAndLogin("owner@example.com");
    const invitee = await registerAndLogin("invitee@example.com");
    const stranger = await registerAndLogin("stranger@example.com");

    const team = await json(base, "POST", "/api/team/create", { name: "Design" }, owner);
    assert.equal(team.status, 201);

    const invite = await json(base, "POST", "/api/team/invite", { teamId: team.data._id, email: "invitee@example.com" }, owner);
    assert.equal(invite.status, 200);
    assert.match(invite.data.inviteLink, /\/join-team\?token=[a-f0-9]{64}$/);
    const token = invite.data.inviteLink.split("token=")[1];

    const stored = [...fakeDb.stores.get("Team").values()][0];
    assert.notEqual(stored.invites[0].token, token, "only a hash is stored");

    assert.equal((await json(base, "POST", "/api/team/invite", { teamId: team.data._id, email: "x@example.com" }, stranger)).status, 403);
    const wrongAccount = await json(base, "POST", "/api/team/join", { token }, stranger);
    assert.equal(wrongAccount.status, 403);
    assert.doesNotMatch(wrongAccount.data.error.message, /invitee@example\.com/, "the invited address is not revealed");

    // The invited address must be proven before the invite counts.
    const unverified = await json(base, "POST", "/api/team/join", { token }, invitee);
    assert.equal(unverified.status, 403);
    assert.equal(unverified.data.error.code, "EMAIL_NOT_VERIFIED");
    await verifyEmail(invitee, "invitee@example.com");
    assert.equal((await json(base, "POST", "/api/team/join", { token }, invitee)).status, 200);
    assert.equal((await json(base, "POST", "/api/team/join", { token }, invitee)).status, 400, "single use");

    const mine = await json(base, "GET", "/api/team/my", null, invitee);
    assert.equal(mine.data.length, 1);
    assert.equal(mine.data[0].invites, undefined, "invite tokens are never returned");
  });

  it("rejects malformed ids with 400", async () => {
    const owner = await registerAndLogin("owner2@example.com");
    assert.equal((await json(base, "POST", "/api/team/invite", { teamId: "abc", email: "x@example.com" }, owner)).status, 400);
  });
});

describe("Google sign-in (not configured)", () => {
  it("redirects to login when Google is not configured", async () => {
    const res = await fetch(`${base}/auth/google`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.match(res.headers.get("location"), /\/login\?error=google_unavailable/);
  });
});

describe("account deletion", () => {
  it("requires the password and removes the account", async () => {
    const token = await registerAndLogin("leaving@example.com");
    const { browser: other } = await login("leaving@example.com");
    const saved = token.clone();
    assert.equal((await json(base, "DELETE", "/api/auth/account", { password: "nope" }, token)).status, 400);
    assert.equal((await json(base, "DELETE", "/api/auth/account", { password: "correct horse 1" }, token)).status, 200);
    assert.ok(!token.cookies.has("qc_sid"), "cookie cleared");
    assert.equal((await json(base, "GET", "/api/me", null, saved)).status, 401);
    assert.equal((await json(base, "GET", "/api/me", null, other)).status, 401);
  });
});

describe("database outage", () => {
  it("readiness reports database and processing state without pool internals", async () => {
    const res = await fetch(`${base}/health/ready`);
    const body = await res.json();
    assert.equal(res.status, 200);
    // "indexes" is the cached startup index check (utils/indexCheck.js); it has not run here.
    assert.deepEqual(body, { ok: true, database: "up", processing: "up", indexes: "pending" });
  });

  it("keeps tools and pages up while account routes return 503", async () => {
    fakeDb.restore(); // readyState is now the real (disconnected) value
    const down = await json(base, "POST", "/api/login", { email: "a@example.com", password: "whatever1" });
    assert.equal(down.status, 503);
    assert.equal(down.data.error.code, "DATABASE_UNAVAILABLE");
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/health/ready`)).status, 503);
    assert.equal((await fetch(`${base}/merge-pdf`)).status, 200);
    fakeDb = helpers.installFakeDb();
  });
});
