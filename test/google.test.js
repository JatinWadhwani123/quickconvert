// Google sign-in: OAuth state, account matching and linking (regression tests for
// Phase 2.5 R-09, R-07 and the "never link by email string" rule).
// Google itself is replaced by a stub strategy: ?code=<key> yields PROFILES[key].
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
// helpers.js removed Google credentials; set dummy ones before the app loads.
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";

const speakeasy = require("speakeasy");
const Strategy = require("passport-strategy");
const mailer = require("../utils/mailer");
const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });

const { json, client } = helpers;
let fakeDb;
let base;
let close;

const PROFILES = {
  newbie: { id: "g-newbie", displayName: "New Person", emails: [{ value: "newbie@gmail.com", verified: true }] },
  victim: { id: "g-victim", displayName: "Victim", emails: [{ value: "victim@gmail.com", verified: true }] },
  owner: { id: "g-owner", displayName: "Owner", emails: [{ value: "owner@gmail.com", verified: true }] },
  other: { id: "g-other", displayName: "Other", emails: [{ value: "someone-else@gmail.com", verified: true }] },
  legacy: { id: "g-legacy", displayName: "Legacy", emails: [{ value: "legacy@gmail.com", verified: true }] },
  renamed: { id: "g-newbie", displayName: "New Person", emails: [{ value: "newbie-renamed@gmail.com", verified: true }] },
  unverified: { id: "g-unverified", emails: [{ value: "unverified@gmail.com", verified: false }] },
  attacker: { id: "g-attacker", displayName: "Attacker", emails: [{ value: "attacker@gmail.com", verified: true }] }
};

class StubGoogle extends Strategy {
  constructor() {
    super();
    this.name = "google";
  }
  authenticate(req) {
    const profile = PROFILES[req.query.code];
    return profile ? this.success(profile) : this.fail();
  }
}

before(async () => {
  fakeDb = helpers.installFakeDb();
  ({ base, close } = await helpers.startServer());
  const { passport, configurePassport } = require("../config/passport");
  assert.equal(configurePassport(), true);
  passport.use("google", new StubGoogle());
});

after(async () => {
  await close();
  fakeDb.restore();
  await require("../services/jobPool").getPool().close();
});

const cookieFrom = res => (res.headers.getSetCookie?.() || []).find(c => c.startsWith("qc_oauth_state="));
const cookiePair = header => header.split(";")[0];

// Starts a sign-in like a browser: returns the state sent to Google and the cookie.
async function startLogin() {
  const res = await fetch(`${base}/auth/google`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location"));
  assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(location.searchParams.get("redirect_uri"), "https://quickconvert.online/auth/google/callback");
  const cookie = cookieFrom(res);
  assert.ok(cookie, "state cookie set");
  return { state: location.searchParams.get("state"), cookie };
}

// Google's redirect back to us, as the browser makes it: the state cookie plus any
// cookies the browser already has (`browser`, which also keeps what is set).
async function callback({ code, state, cookie, error, browser = client() }) {
  const params = new URLSearchParams();
  if (code) params.set("code", code);
  if (state) params.set("state", state);
  if (error) params.set("error", error);
  const pairs = [cookie ? cookiePair(cookie) : null, browser.cookies.size ? browser.header() : null].filter(Boolean);
  const res = await fetch(`${base}/auth/google/callback?${params}`, {
    redirect: "manual",
    headers: pairs.length ? { Cookie: pairs.join("; ") } : {}
  });
  helpers.storeCookies(browser, res.headers);
  return { status: res.status, location: res.headers.get("location") || "", setCookie: cookieFrom(res), browser, cookies: helpers.parseSetCookies(res.headers) };
}

// A completed Google sign-in: the callback itself sets the session cookie.
async function googleLogin(profileKey, browser = client()) {
  const { state, cookie } = await startLogin();
  return callback({ code: profileKey, state, cookie, browser });
}

async function signedIn(result) {
  assert.equal(result.location, "/auth-success.html", "no credential in the redirect URL");
  const session = await json(base, "GET", "/api/auth/session", null, result.browser);
  assert.equal(session.data.signedIn, true);
  result.browser.csrf = session.data.csrfToken;
  return result.browser;
}

async function register(email, password = "correct horse 1") {
  const browser = client();
  const res = await json(base, "POST", "/api/register", { email, password }, browser);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return browser;
}

async function startLink(browser) {
  const res = await json(base, "POST", "/api/auth/google/link", undefined, browser);
  const state = res.cookies.find(c => c.name === "qc_oauth_state");
  return { status: res.status, data: res.data, cookie: state?.raw, state: res.data?.url ? new URL(res.data.url).searchParams.get("state") : null };
}

describe("OAuth state (login CSRF protection)", () => {
  it("sets an HttpOnly, SameSite=Lax state cookie scoped to /auth/google", async () => {
    const { state, cookie } = await startLogin();
    assert.ok(state.length >= 40, "random state");
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\/auth\/google/i);
    assert.doesNotMatch(cookie, new RegExp(state), "the cookie holds a hash, not the state itself");
  });

  it("refuses a callback without the state cookie (attacker-sent callback link)", async () => {
    // The attacker completed Google sign-in with their own account and sends the
    // victim the callback URL: the victim's browser has no matching cookie.
    const attacker = await startLogin();
    const res = await callback({ code: "attacker", state: attacker.state });
    assert.equal(res.status, 302);
    assert.equal(res.location, "/login?error=google_state");
  });

  it("refuses a callback whose state does not match the cookie", async () => {
    const victim = await startLogin();
    const attacker = await startLogin();
    const res = await callback({ code: "attacker", state: attacker.state, cookie: victim.cookie });
    assert.equal(res.location, "/login?error=google_state");
  });

  it("refuses a callback with no state, a tampered cookie, or a replayed state", async () => {
    const { state, cookie } = await startLogin();
    assert.equal((await callback({ code: "newbie", cookie })).location, "/login?error=google_state");
    const tampered = cookie.replace(/qc_oauth_state=([^;.]+\.[^;.]+\.)[^;]+/, "qc_oauth_state=$1AAAA");
    assert.equal((await callback({ code: "newbie", state, cookie: tampered })).location, "/login?error=google_state");

    const fresh = await startLogin();
    const ok = await callback({ code: "newbie", state: fresh.state, cookie: fresh.cookie });
    assert.equal(ok.location, "/auth-success.html");
    assert.match(ok.setCookie, /Expires=Thu, 01 Jan 1970/, "state cookie cleared after use");
    const replay = await callback({ code: "newbie", state: fresh.state, cookie: fresh.cookie });
    assert.equal(replay.location, "/login?error=google_state", "state is single use");
  });

  it("Security-1: refuses a state cookie with no token type or signed with another secret", async () => {
    const jwt = require("jsonwebtoken");
    const { sha256 } = require("../utils/tokens");
    const forged = (payload, secret) => {
      const state = require("crypto").randomBytes(24).toString("base64url");
      const token = jwt.sign({ n: sha256(state), ...payload }, secret, { expiresIn: "10m" });
      return { state, cookie: `qc_oauth_state=${token}` };
    };
    const untyped = forged({}, process.env.JWT_SECRET);
    assert.equal((await callback({ code: "newbie", ...untyped })).location, "/login?error=google_state", "untyped");
    const wrongSecret = forged({ typ: "oauth_state" }, "a-different-secret-".padEnd(48, "q"));
    assert.equal((await callback({ code: "newbie", ...wrongSecret })).location, "/login?error=google_state", "wrong secret");
    // Control: the same construction, typed and signed with the right secret, is accepted.
    const proper = forged({ typ: "oauth_state" }, process.env.JWT_SECRET);
    assert.equal((await callback({ code: "newbie", ...proper })).location, "/auth-success.html", "control");
  });

  it("reports a cancelled Google consent and a missing code", async () => {
    let s = await startLogin();
    assert.equal((await callback({ error: "access_denied", state: s.state, cookie: s.cookie })).location, "/login?error=google_cancelled");
    s = await startLogin();
    assert.equal((await callback({ state: s.state, cookie: s.cookie })).location, "/login?error=google_failed");
  });
});

describe("Google account matching", () => {
  it("creates a new verified account and signs in with an HttpOnly session cookie", async () => {
    const res = await googleLogin("newbie");
    const sid = res.cookies.find(c => c.name === "qc_sid");
    assert.ok(sid && sid.attrs.httponly && /lax/i.test(sid.attrs.samesite), "HttpOnly SameSite=Lax session cookie");
    const browser = await signedIn(res);
    const me = await json(base, "GET", "/api/me", null, browser);
    assert.equal(me.data.email, "newbie@gmail.com");
    assert.equal(me.data.emailVerified, true);
    assert.equal(me.data.googleLinked, true);
  });

  it("matches by Google account id, not by the email address", async () => {
    // Same Google id, different (renamed) address: still the same account.
    const browser = await signedIn(await googleLogin("renamed"));
    const me = await json(base, "GET", "/api/me", null, browser);
    assert.equal(me.data.email, "newbie@gmail.com");
  });

  it("never links an existing password account just because the email matches", async () => {
    const token = await register("owner@gmail.com");
    const res = await googleLogin("owner");
    assert.equal(res.location, "/login?error=google_link_required");
    assert.ok(!res.browser.cookies.has("qc_sid"), "no session");
    const stored = fakeDb.users().find(u => u.email === "owner@gmail.com");
    assert.equal(stored.googleId, undefined, "no Google id attached");
    assert.notEqual(stored.password, "", "password untouched");
    assert.equal((await json(base, "GET", "/api/me", null, token)).status, 200, "owner's session untouched");
  });

  it("refuses Google accounts whose email Google has not verified", async () => {
    assert.equal((await googleLogin("unverified")).location, "/login?error=google_email");
  });

  it("binds a legacy Google-created account once and revokes its old sessions", async () => {
    const User = require("../models/user");
    const jwt = require("jsonwebtoken");
    const legacy = await User.create({ email: "legacy@gmail.com", password: "", authProvider: "google" });
    // A login token from the old site (e.g. one it put in a URL).
    const oldToken = jwt.sign({ id: String(legacy._id), v: 0, typ: "session" }, process.env.JWT_SECRET, { expiresIn: "7d" });
    fakeDb.updateUser("legacy@gmail.com", { emailVerified: undefined });

    await signedIn(await googleLogin("legacy"));
    assert.equal(fakeDb.users().find(u => u.email === "legacy@gmail.com").googleId, "g-legacy");
    // Security-1: an old login token signs in nowhere (the upgrade endpoint is gone).
    const upgrade = await json(base, "POST", "/api/auth/session/upgrade", undefined, client(), { headers: { Authorization: `Bearer ${oldToken}` } });
    assert.equal(upgrade.status, 404, "no token exchange");
    assert.equal((await json(base, "GET", "/api/auth/me", null, oldToken)).status, 401, "old token is not a session");

    // A different Google account with the same address can never take it over.
    PROFILES.legacyImpostor = { id: "g-impostor", emails: [{ value: "legacy@gmail.com", verified: true }] };
    assert.equal((await googleLogin("legacyImpostor")).location, "/login?error=google_mismatch");
  });

  it("still requires 2FA after Google sign-in", async () => {
    const User = require("../models/user");
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    await User.updateOne({ email: "newbie@gmail.com" }, { $set: { twoFactorEnabled: true, twoFactorSecret: secret } });
    const res = await googleLogin("newbie");
    assert.equal(res.location, "/login?mfa=1");
    assert.ok(!res.browser.cookies.has("qc_sid"), "no session before the second factor");
    assert.ok(res.browser.cookies.has("qc_mfa"), "pending-2FA cookie");
    assert.equal((await json(base, "GET", "/api/me", null, res.browser)).status, 401);
    const done = await json(base, "POST", "/api/2fa/login", { token: speakeasy.totp({ secret, encoding: "base32" }) }, res.browser);
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal((await json(base, "GET", "/api/me", null, res.browser)).data.email, "newbie@gmail.com");
    await User.updateOne({ email: "newbie@gmail.com" }, { $set: { twoFactorEnabled: false, twoFactorSecret: "" } });
  });
});

describe("Connect Google (signed-in linking)", () => {
  it("links the Google account to the signed-in user who started it, and verifies a matching email", async () => {
    const token = await register("victim@gmail.com");
    const link = await startLink(token);
    assert.equal(link.status, 200);
    assert.match(link.cookie, /HttpOnly/i);

    const res = await callback({ code: "victim", state: link.state, cookie: link.cookie });
    assert.equal(res.location, "/dashboard?google=linked");
    const me = await json(base, "GET", "/api/me", null, token);
    assert.equal(me.data.googleLinked, true);
    assert.equal(me.data.emailVerified, true, "Google verified the same address");

    const viaGoogle = await signedIn(await googleLogin("victim"));
    assert.equal((await json(base, "GET", "/api/me", null, viaGoogle)).data.email, "victim@gmail.com");
  });

  it("requires a signed-in user to start linking", async () => {
    assert.equal((await json(base, "POST", "/api/auth/google/link", undefined, client())).status, 401);
  });

  it("refuses a Google account already linked to someone else", async () => {
    const token = await register("second@example.com");
    const link = await startLink(token);
    const res = await callback({ code: "newbie", state: link.state, cookie: link.cookie });
    assert.equal(res.location, "/dashboard?google=in_use");
    assert.equal((await json(base, "GET", "/api/me", null, token)).data.googleLinked, false);
  });

  it("does not verify the account email when the Google address differs", async () => {
    const token = await register("third@example.com");
    const link = await startLink(token);
    await callback({ code: "other", state: link.state, cookie: link.cookie });
    const me = await json(base, "GET", "/api/me", null, token);
    assert.equal(me.data.googleLinked, true);
    assert.equal(me.data.emailVerified, false);
  });

  it("cannot transfer the link to another account: the session must still be valid", async () => {
    const token = await register("fourth@example.com");
    const link = await startLink(token);
    // The user signs out everywhere (or changes password) before Google returns.
    await json(base, "POST", "/api/auth/logout-all", {}, token);
    PROFILES.fourth = { id: "g-fourth", emails: [{ value: "fourth@example.com", verified: true }] };
    const res = await callback({ code: "fourth", state: link.state, cookie: link.cookie });
    assert.equal(res.location, "/dashboard?google=expired");
    assert.equal(fakeDb.users().find(u => u.email === "fourth@example.com").googleId, undefined);
  });
});

describe("pre-registration attack, end to end", () => {
  it("the real owner recovers via password reset, then connects Google", async () => {
    const User = require("../models/user");
    // Attacker registers the victim's address and (on the old code) managed to bind 2FA.
    const attackerToken = await register("target@gmail.com", "attacker pass 1");
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    await User.updateOne({ email: "target@gmail.com" }, { $set: { twoFactorEnabled: true, twoFactorSecret: secret } });

    // Google sign-in does not hand the victim the attacker-made account.
    PROFILES.target = { id: "g-target", emails: [{ value: "target@gmail.com", verified: true }] };
    assert.equal((await googleLogin("target")).location, "/login?error=google_link_required");

    // The victim resets the password from their mailbox.
    await json(base, "POST", "/api/reset/send-otp", { email: "target@gmail.com" });
    const otp = sent[sent.length - 1].html.match(/>(\d{6})</)[1];
    const reset = await json(base, "POST", "/api/reset/verify-reset", { email: "target@gmail.com", otp, newPassword: "victim pass 99", confirmPassword: "victim pass 99" });
    assert.equal(reset.status, 200);

    assert.equal((await json(base, "GET", "/api/me", null, attackerToken)).status, 401, "attacker session revoked");
    const victim = client();
    const login = await json(base, "POST", "/api/login", { email: "target@gmail.com", password: "victim pass 99" }, victim);
    assert.equal(login.status, 200);
    assert.equal(login.data.signedIn, true, "no attacker 2FA in the way");
    assert.equal(login.data.requires2FA, undefined);

    const link = await startLink(victim);
    assert.equal((await callback({ code: "target", state: link.state, cookie: link.cookie })).location, "/dashboard?google=linked");
  });
});

// Stage 5.2c. The browser navigates to the callback, so every failure must end on a page
// that explains it. Before, an unexpected error showed raw JSON (the 2026-12-14 outage:
// {"error":{"code":"INTERNAL_SERVER_ERROR",...}} after Google sign-in).
describe("callback failures end on a page, never on a JSON body", () => {
  it("a session write that fails (the legacy unique tokenHash index) redirects to /login?error=google_failed", async () => {
    fakeDb.addIndex("Session", { tokenHash: 1 }, { unique: true });
    try {
      const result = await googleLogin("newbie");
      assert.equal(result.status, 302);
      assert.equal(result.location, "/login?error=google_failed");
      assert.equal(result.cookies.find(c => c.name === "qc_sid" || c.name === "__Host-qc_sid"), undefined, "no session cookie");
    } finally {
      fakeDb.clearIndexes();
    }
    assert.equal((await googleLogin("newbie")).location, "/auth-success.html", "works again once the index is gone");
  });

  it("an unexpected error while connecting Google redirects to /dashboard?google=failed", async () => {
    const browser = await register("link-error@example.com");
    const link = await startLink(browser);
    assert.equal(link.status, 200);
    const User = require("../models/user");
    const original = User.findOne;
    User.findOne = () => { throw new Error("simulated database failure"); };
    try {
      const result = await callback({ code: "attacker", state: link.state, cookie: link.cookie });
      assert.equal(result.status, 302);
      assert.equal(result.location, "/dashboard?google=failed");
    } finally {
      User.findOne = original;
    }
  });

  it("with the database down, sign-in redirects to /login?error=google_unavailable instead of a JSON 503", async () => {
    const mongoose = require("mongoose");
    const { state, cookie } = await startLogin();
    Object.defineProperty(mongoose.connection, "readyState", { configurable: true, get: () => 0 });
    try {
      const result = await callback({ code: "newbie", state, cookie });
      assert.equal(result.status, 302);
      assert.equal(result.location, "/login?error=google_unavailable");
    } finally {
      Object.defineProperty(mongoose.connection, "readyState", { configurable: true, get: () => 1 });
    }
  });
});
