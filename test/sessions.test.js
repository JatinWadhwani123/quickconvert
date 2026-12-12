// Cookie sessions and CSRF (SEC-008, Phase 2.7): cookie flags, expiry, rotation,
// revocation, per-device logout, CSRF and cross-origin requests, old login tokens
// (Security-1: never accepted) and unauthenticated access to every account endpoint.
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const helpers = require("./helpers");
const jwt = require("jsonwebtoken");
const mailer = require("../utils/mailer");
mock.method(mailer, "sendMail", async () => {});

const { json, client } = helpers;
const sessions = require("../services/sessions");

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

const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
let counter = 0;
const uniqueEmail = label => `${label}-${++counter}@example.com`;

async function signUp(label = "user") {
  const email = uniqueEmail(label);
  const browser = client();
  const res = await json(base, "POST", "/api/register", { email, password: "correct horse 1" }, browser);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return { email, browser, res };
}

async function signIn(email) {
  const browser = client();
  const res = await json(base, "POST", "/api/login", { email, password: "correct horse 1" }, browser);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return browser;
}

const rowFor = browser => fakeDb.sessions().find(row => row._id === sha256(browser.cookies.get("qc_sid")));
const me = browser => json(base, "GET", "/api/me", null, browser);

describe("session cookie", () => {
  it("is HttpOnly, SameSite=Lax, Path=/, and the id is never in the response body", async () => {
    const { res, browser } = await signUp("flags");
    const sid = res.cookies.find(c => c.name === "qc_sid");
    assert.ok(sid, "session cookie set");
    assert.equal(sid.attrs.httponly, true, "JavaScript cannot read it");
    assert.equal(String(sid.attrs.samesite).toLowerCase(), "lax");
    assert.equal(sid.attrs.path, "/");
    assert.equal(sid.attrs.domain, undefined, "host-only");
    assert.ok(Number(sid.attrs["max-age"]) > 29 * 24 * 3600 && Number(sid.attrs["max-age"]) <= 30 * 24 * 3600, "30-day cap");
    assert.match(sid.value, /^[A-Za-z0-9_-]{43}$/, "256 random bits");
    assert.doesNotMatch(JSON.stringify(res.data), new RegExp(sid.value), "id not in the body");
    assert.equal(res.data.token, undefined);

    const hint = res.cookies.find(c => c.name === "qc_signed_in");
    assert.equal(hint.value, "1");
    assert.equal(hint.attrs.httponly, undefined, "the hint is readable by the page and carries no authority");
    const hintOnly = client();
    hintOnly.cookies.set("qc_signed_in", "1");
    assert.equal((await me(hintOnly)).status, 401, "the hint alone does not authenticate");

    // Only the hash of the id is stored.
    const row = rowFor(browser);
    assert.ok(row, "row keyed by sha256(id)");
    assert.ok(!fakeDb.sessions().some(r => r._id === sid.value));
    assert.ok(row.csrfToken && row.csrfToken !== sid.value);
  });

  it("uses __Host- names and the Secure flag in production", () => {
    const prod = sessions.cookieSettings(true);
    assert.equal(prod.session.name, "__Host-qc_sid");
    assert.equal(prod.mfa.name, "__Host-qc_mfa");
    for (const cookie of [prod.session, prod.mfa, prod.hint]) {
      assert.equal(cookie.options.secure, true);
      assert.equal(cookie.options.path, "/", "__Host- requires Path=/");
      assert.equal(cookie.options.domain, undefined, "__Host- forbids Domain");
      assert.equal(cookie.options.sameSite, "lax");
    }
    assert.equal(prod.session.options.httpOnly, true);
    assert.equal(prod.mfa.options.httpOnly, true);
    const dev = sessions.cookieSettings(false);
    assert.equal(dev.session.name, "qc_sid");
    assert.equal(dev.session.options.secure, false, "plain http://localhost in development");
  });

  it("a login token in an Authorization header no longer authenticates", async () => {
    const { email } = await signUp("bearer");
    const user = fakeDb.users().find(u => u.email === email);
    const legacy = jwt.sign({ id: String(user._id), v: 0, typ: "session" }, process.env.JWT_SECRET, { expiresIn: "7d" });
    assert.equal((await json(base, "GET", "/api/me", null, legacy)).status, 401);
    assert.equal((await json(base, "GET", "/api/team/my", null, legacy)).status, 401);
  });

  it("GET /api/auth/session reports the state and is never cached", async () => {
    const anonymous = await json(base, "GET", "/api/auth/session", null, client());
    assert.deepEqual(anonymous.data, { signedIn: false });
    assert.equal(anonymous.headers.get("cache-control"), "no-store");
    const { browser, email } = await signUp("state");
    const state = await json(base, "GET", "/api/auth/session", null, browser);
    assert.equal(state.data.signedIn, true);
    assert.equal(state.data.user.email, email);
    assert.equal(state.data.csrfToken, browser.csrf);
    assert.equal(state.data.user.password, undefined);
  });
});

describe("unauthenticated requests", () => {
  const PROTECTED = [
    ["GET", "/api/me"], ["GET", "/api/auth/me"], ["PUT", "/api/auth/update"], ["POST", "/api/auth/change-password"],
    ["GET", "/api/auth/2fa/generate"], ["POST", "/api/auth/2fa/verify"], ["POST", "/api/auth/2fa/disable"],
    ["POST", "/api/auth/verify-email/send"], ["POST", "/api/auth/verify-email/confirm"], ["POST", "/api/auth/logout-all"],
    ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/0123456789abcdef01234567"], ["DELETE", "/api/auth/account"],
    ["POST", "/api/auth/google/link"], ["POST", "/api/team/create"], ["GET", "/api/team/my"], ["POST", "/api/team/invite"],
    ["POST", "/api/team/join"]
  ];
  it("every account endpoint answers 401 without a session", async () => {
    const statuses = [];
    for (const [method, route] of PROTECTED) {
      const res = await json(base, method, route, method === "GET" ? undefined : {}, client());
      statuses.push(`${method} ${route} ${res.status}`);
      assert.equal(res.status, 401, `${method} ${route}`);
      assert.equal(res.data.error.code, "NOT_SIGNED_IN");
    }
  });

  it("Security-1: an old login token sent as Bearer is refused by every account endpoint", async () => {
    const { email } = await signUp("bearer-everywhere");
    const user = fakeDb.users().find(u => u.email === email);
    const tokens = {
      liveFormat: jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: "7d" }),
      typedSession: jwt.sign({ id: String(user._id), v: 0, typ: "session" }, process.env.JWT_SECRET, { expiresIn: "7d" }),
      wrongSecret: jwt.sign({ id: String(user._id), v: 0, typ: "session" }, "a-different-secret-".padEnd(48, "q"), { expiresIn: "7d" })
    };
    for (const [name, token] of Object.entries(tokens)) {
      for (const [method, route] of PROTECTED) {
        const res = await json(base, method, route, method === "GET" ? undefined : {}, token);
        assert.equal(res.status, 401, `${name}: ${method} ${route}`);
        assert.equal(res.data.error.code, "NOT_SIGNED_IN", `${name}: ${method} ${route}`);
      }
      const state = await json(base, "GET", "/api/auth/session", null, token);
      assert.deepEqual(state.data, { signedIn: false }, `${name}: session state`);
    }
    // Nothing changed: the account still exists, unrenamed, with its one session.
    const after = fakeDb.users().find(u => u.email === email);
    assert.ok(after, "account not deleted");
    assert.equal(after.name || "", user.name || "");
  });
});

describe("expiry and rotation", () => {
  it("an idle session expires after 7 days and its row is removed", async () => {
    const { browser } = await signUp("idle");
    const row = rowFor(browser);
    fakeDb.updateSessions({ _id: row._id }, { expiresAt: new Date(Date.now() - 1000) });
    const res = await me(browser);
    assert.equal(res.status, 401);
    assert.ok(!fakeDb.sessions().some(r => r._id === row._id), "expired row deleted");
    assert.ok(!browser.cookies.has("qc_sid") && !browser.cookies.has("qc_signed_in"), "cookies cleared");
  });

  it("the 30-day absolute limit holds even for an active session", async () => {
    const { browser } = await signUp("absolute");
    const row = rowFor(browser);
    fakeDb.updateSessions({ _id: row._id }, { absoluteExpiresAt: new Date(Date.now() - 1000) });
    assert.equal((await me(browser)).status, 401);
  });

  it("use slides the idle expiry forward (at most once an hour), never past the absolute limit", async () => {
    const { browser } = await signUp("slide");
    const row = rowFor(browser);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    const soon = new Date(Date.now() + 3600 * 1000);
    fakeDb.updateSessions({ _id: row._id }, { lastSeenAt: twoHoursAgo, expiresAt: soon });
    assert.equal((await me(browser)).status, 200);
    const touched = rowFor(browser);
    assert.ok(new Date(touched.expiresAt) > new Date(Date.now() + 6 * 24 * 3600 * 1000), "idle expiry extended to 7 days");
    assert.ok(new Date(touched.expiresAt) <= new Date(touched.absoluteExpiresAt));

    const cap = new Date(Date.now() + 3600 * 1000 * 3);
    fakeDb.updateSessions({ _id: row._id }, { lastSeenAt: twoHoursAgo, absoluteExpiresAt: cap });
    await me(browser);
    assert.ok(new Date(rowFor(browser).expiresAt) <= cap, "clamped to the absolute limit");
  });

  it("rotates the session id after 24 hours, keeping the old one for a 60-second grace period", async () => {
    const { browser } = await signUp("rotate");
    const oldId = browser.cookies.get("qc_sid");
    const old = rowFor(browser);
    fakeDb.updateSessions({ _id: old._id }, { issuedAt: new Date(Date.now() - 25 * 3600 * 1000) });
    const before = browser.clone();

    // Several tabs at once: exactly one rotation, and every request succeeds.
    const tabs = [browser, before.clone(), before.clone()];
    const results = await Promise.all(tabs.map(tab => me(tab)));
    assert.ok(results.every(r => r.status === 200), results.map(r => r.status).join(","));
    const device = fakeDb.sessions().filter(r => r.deviceId === old.deviceId);
    assert.equal(device.length, 2, "old (in grace) + exactly one new id");
    assert.notEqual(browser.cookies.get("qc_sid"), oldId, "new id set");
    const fresh = rowFor(browser);
    assert.equal(fresh.csrfToken, old.csrfToken, "CSRF token survives rotation, so open tabs keep working");
    assert.equal(String(fresh.absoluteExpiresAt), String(old.absoluteExpiresAt), "rotation never extends the absolute limit");

    assert.equal((await me(before.clone())).status, 200, "old id still accepted during the grace period");
    fakeDb.updateSessions({ _id: old._id }, { expiresAt: new Date(Date.now() - 1) });
    assert.equal((await me(before.clone())).status, 401, "old id refused after the grace period");
    assert.equal((await me(browser)).status, 200);

    const listed = await json(base, "GET", "/api/auth/sessions", null, browser);
    assert.equal(listed.data.length, 1, "one device, not one row per id");
  });
});

describe("logout and revocation", () => {
  it("logout deletes the server-side session: a copied cookie stops working", async () => {
    const { browser } = await signUp("logout");
    const copy = browser.clone();
    const row = rowFor(browser);
    const res = await json(base, "POST", "/api/auth/logout", undefined, browser);
    assert.equal(res.status, 200);
    assert.ok(!fakeDb.sessions().some(r => r._id === row._id), "row deleted");
    assert.ok(!browser.cookies.has("qc_sid"), "cookie cleared");
    assert.equal((await me(copy)).status, 401, "the old cookie value is dead on the server");
  });

  it("logout with an expired or missing session still clears the cookies", async () => {
    const stale = client();
    stale.cookies.set("qc_sid", "A".repeat(43));
    stale.cookies.set("qc_signed_in", "1");
    const res = await json(base, "POST", "/api/auth/logout", undefined, stale);
    assert.equal(res.status, 200);
    assert.equal(stale.cookies.size, 0);
  });

  it("several browsers have independent sessions; one logging out does not affect the others", async () => {
    const { email, browser: laptop } = await signUp("multi");
    const phone = await signIn(email);
    const tablet = await signIn(email);
    assert.notEqual(laptop.cookies.get("qc_sid"), phone.cookies.get("qc_sid"));
    assert.notEqual(laptop.csrf, phone.csrf, "each browser has its own CSRF token");

    const list = await json(base, "GET", "/api/auth/sessions", null, phone);
    assert.equal(list.data.length, 3);
    assert.equal(list.data.filter(d => d.current).length, 1);
    assert.ok(list.data.every(d => /^[a-f0-9]{24}$/.test(d.id) && !("csrfToken" in d) && !("_id" in d)), "no secrets in the list");

    await json(base, "POST", "/api/auth/logout", undefined, phone);
    assert.equal((await me(phone)).status, 401);
    assert.equal((await me(laptop)).status, 200);
    assert.equal((await me(tablet)).status, 200);
  });

  it("signs out one other device from the dashboard list", async () => {
    const { email, browser: laptop } = await signUp("device");
    const phone = await signIn(email);
    const phoneDevice = rowFor(phone).deviceId;
    const res = await json(base, "DELETE", `/api/auth/sessions/${phoneDevice}`, undefined, laptop);
    assert.equal(res.status, 200);
    assert.equal(res.data.current, false);
    assert.equal((await me(phone)).status, 401);
    assert.equal((await me(laptop)).status, 200);
    assert.equal((await json(base, "DELETE", `/api/auth/sessions/${phoneDevice}`, undefined, laptop)).status, 404);
  });

  it("cannot sign out another user's device", async () => {
    const { browser: alice } = await signUp("alice");
    const { browser: bob } = await signUp("bob");
    const bobDevice = rowFor(bob).deviceId;
    assert.equal((await json(base, "DELETE", `/api/auth/sessions/${bobDevice}`, undefined, alice)).status, 404);
    assert.equal((await me(bob)).status, 200);
    assert.equal((await json(base, "DELETE", "/api/auth/sessions/not-an-id", undefined, alice)).status, 400);
  });

  it("raising tokenVersion (any security change) invalidates every session of the user", async () => {
    const { email, browser } = await signUp("version");
    const other = await signIn(email);
    fakeDb.updateUser(email, { tokenVersion: 7 });
    assert.equal((await me(browser)).status, 401);
    assert.equal((await me(other)).status, 401);
  });

  it("logging in replaces any session id the browser already had (no session fixation)", async () => {
    const { email: attackerEmail, browser: attacker } = await signUp("fixer");
    const { email: victimEmail } = await signUp("fixed");
    // The victim's browser somehow carries the attacker's (or any) session id.
    const victim = attacker.clone();
    const planted = rowFor(attacker)._id;
    await json(base, "POST", "/api/login", { email: victimEmail, password: "correct horse 1" }, victim);
    assert.notEqual(victim.cookies.get("qc_sid"), attacker.cookies.get("qc_sid"));
    assert.ok(!fakeDb.sessions().some(r => r._id === planted), "the planted id was destroyed");
    assert.equal((await me(victim)).data.email, victimEmail);
    assert.equal((await me(attacker)).status, 401, "the planted id is not signed in as the victim");
    assert.ok(attackerEmail);
  });

  it("email verification gives this browser a new session id without signing others out", async () => {
    const sent = [];
    mailer.sendMail.mock.mockImplementation(async message => { sent.push(message); });
    const { email, browser } = await signUp("verify");
    const other = await signIn(email);
    const before = browser.clone();
    await json(base, "POST", "/api/auth/verify-email/send", {}, browser);
    const code = sent[sent.length - 1].html.match(/>(\d{6})</)[1];
    const res = await json(base, "POST", "/api/auth/verify-email/confirm", { code }, browser);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.notEqual(browser.cookies.get("qc_sid"), before.cookies.get("qc_sid"));
    assert.equal((await me(before)).status, 401, "previous id retired");
    assert.equal((await me(browser)).status, 200);
    assert.equal((await me(other)).status, 200);
  });
});

describe("CSRF and cross-origin requests", () => {
  it("refuses state-changing account requests without an Origin or Referer", async () => {
    const { browser } = await signUp("csrf-origin");
    const res = await json(base, "PUT", "/api/auth/update", { name: "x" }, browser, { headers: { Origin: null } });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, "CSRF_ORIGIN");
    const login = await json(base, "POST", "/api/login", { email: "a@example.com", password: "x" }, client(), { headers: { Origin: null } });
    assert.equal(login.status, 403, "login CSRF blocked too");
    const referer = await json(base, "PUT", "/api/auth/update", { name: "ok" }, browser, { headers: { Origin: null, Referer: `${base}/dashboard` } });
    assert.equal(referer.status, 200, "Referer from our own site is accepted when Origin is absent");
  });

  it("refuses requests from another site's origin, even with a valid session and token", async () => {
    const { browser } = await signUp("csrf-evil");
    for (const origin of ["https://evil.example", "null", "https://quickconvert.online.evil.example"]) {
      const res = await json(base, "PUT", "/api/auth/update", { name: "pwned" }, browser, { headers: { Origin: origin } });
      assert.equal(res.status, 403, origin);
    }
    const referer = await json(base, "POST", "/api/auth/logout-all", {}, browser, { headers: { Origin: null, Referer: "https://evil.example/page" } });
    assert.equal(referer.status, 403);
    assert.equal((await me(browser)).status, 200, "still signed in");
  });

  it("requires the session's own CSRF token on every state-changing signed-in request", async () => {
    const { email, browser } = await signUp("csrf-token");
    const other = await signIn(email);
    const missing = await json(base, "PUT", "/api/auth/update", { name: "x" }, browser, { headers: { "X-CSRF-Token": null } });
    assert.equal(missing.status, 403);
    assert.equal(missing.data.error.code, "CSRF_MISSING");
    const forged = await json(base, "PUT", "/api/auth/update", { name: "x" }, browser, { headers: { "X-CSRF-Token": "none" } });
    assert.equal(forged.data.error.code, "CSRF_INVALID");
    const wrongSession = await json(base, "PUT", "/api/auth/update", { name: "x" }, browser, { headers: { "X-CSRF-Token": other.csrf } });
    assert.equal(wrongSession.status, 403, "another browser's token does not work");
    for (const [method, route, body] of [
      ["POST", "/api/auth/logout-all", {}], ["DELETE", "/api/auth/account", { password: "correct horse 1" }],
      ["POST", "/api/team/create", { name: "Team" }], ["POST", "/api/auth/change-password", { currentPassword: "correct horse 1", newPassword: "another pass 1" }],
      ["POST", "/api/auth/google/link", {}], ["POST", "/api/auth/logout", undefined]
    ]) {
      const res = await json(base, method, route, body, browser, { headers: { "X-CSRF-Token": "forged-value" } });
      assert.equal(res.status, 403, `${method} ${route}`);
    }
    assert.equal((await me(browser)).status, 200, "nothing happened");
    const ok = await json(base, "PUT", "/api/auth/update", { name: "Real" }, browser);
    assert.equal(ok.status, 200);
  });

  it("safe requests need no token, and a cross-site page cannot read responses", async () => {
    const { browser } = await signUp("cors");
    const res = await json(base, "GET", "/api/me", null, browser, { headers: { Origin: "https://evil.example" } });
    assert.equal(res.headers.get("access-control-allow-origin"), null, "no CORS grant for foreign origins");
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
    const own = await json(base, "GET", "/api/me", null, browser);
    assert.equal(own.status, 200);
  });

  it("a cross-site preflight for the CSRF header is not granted", async () => {
    const res = await fetch(`${base}/api/auth/update`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "x-csrf-token,content-type" }
    });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const ours = await fetch(`${base}/api/auth/update`, {
      method: "OPTIONS",
      headers: { Origin: base, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "x-csrf-token,content-type" }
    });
    assert.match(ours.headers.get("access-control-allow-headers") || "", /X-CSRF-Token/i);
  });

  it("an HTML form post from another site (no custom header, foreign Origin) is refused", async () => {
    const { browser } = await signUp("form");
    const res = await fetch(`${base}/api/auth/logout-all`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded", Cookie: browser.header() },
      body: "x=1"
    });
    assert.equal(res.status, 403);
    assert.equal((await me(browser)).status, 200);
  });

  it("file tools stay anonymous and are unaffected by the account CSRF rules", async () => {
    const pdf = await helpers.fixtures.textPdf(2);
    const res = await helpers.upload(base, "/split", [{ data: pdf, name: "a.pdf", type: "application/pdf" }], { mode: "extract", pages: "1" });
    assert.equal(res.status, 200);
  });
});

describe("Security-1: old login tokens never sign anyone in", () => {
  // Pre-cookie builds signed { id } only; an interim build added v and typ.
  const liveFormat = (user, secret = process.env.JWT_SECRET, expiresIn = "7d") => jwt.sign({ id: String(user._id) }, secret, { expiresIn });
  const typedFormat = (user, secret = process.env.JWT_SECRET) => jwt.sign({ id: String(user._id), v: user.tokenVersion || 0, typ: "session" }, secret, { expiresIn: "7d" });
  const WRONG_SECRET = "a-different-secret-".padEnd(48, "q");

  it("POST /session/upgrade is gone (404), even with a correctly signed old token", async () => {
    const { email } = await signUp("upgrade-gone");
    const user = fakeDb.users().find(u => u.email === email);
    const tokens = { live2h: liveFormat(user, undefined, "2h"), live7d: liveFormat(user), typed: typedFormat(user) };
    for (const route of ["/api/auth/session/upgrade", "/api/session/upgrade"]) {
      for (const [name, token] of Object.entries(tokens)) {
        const browser = client();
        const res = await json(base, "POST", route, undefined, browser, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res.status, 404, `${route} ${name}`);
        assert.equal(browser.cookies.size, 0, `${route} ${name}: no cookie set`);
        assert.equal((await me(browser)).status, 401, `${route} ${name}: not signed in`);
      }
    }
  });

  it("the CORS preflight no longer offers the Authorization header", async () => {
    const res = await fetch(`${base}/api/auth/me`, {
      method: "OPTIONS",
      headers: { Origin: base, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" }
    });
    assert.doesNotMatch(res.headers.get("access-control-allow-headers") || "", /authorization/i);
  });

  it("tokens with no type, or signed with another secret, are refused for every token type", () => {
    const { verifyToken } = require("../utils/tokens");
    const secret = process.env.JWT_SECRET;
    const payloads = { untyped: { id: "0123456789abcdef01234567" }, untypedWithVersion: { id: "0123456789abcdef01234567", v: 0 } };
    for (const type of ["session", "mfa", "oauth_state"]) {
      for (const [name, payload] of Object.entries(payloads)) {
        assert.throws(() => verifyToken(jwt.sign(payload, secret, { expiresIn: "5m" }), type), `${name} as ${type}`);
      }
      assert.throws(() => verifyToken(jwt.sign({ ...payloads.untypedWithVersion, typ: type }, WRONG_SECRET, { expiresIn: "5m" }), type), `wrong secret as ${type}`);
      // Control: the same payload, typed and signed with the right secret, is accepted.
      assert.equal(verifyToken(jwt.sign({ ...payloads.untypedWithVersion, typ: type }, secret, { expiresIn: "5m" }), type).typ, type);
    }
  });

  it("an untyped or wrong-secret token in the 2FA cookie cannot finish a 2FA sign-in", async () => {
    const speakeasy = require("speakeasy");
    const { email } = await signUp("mfa-untyped");
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    fakeDb.updateUser(email, { twoFactorEnabled: true, twoFactorSecret: secret });
    const user = fakeDb.users().find(u => u.email === email);
    // Codes from distinct 30 s steps, so a code is never refused only for being reused.
    const code = offset => speakeasy.totp({ secret, encoding: "base32", time: Math.floor(Date.now() / 1000) + offset });
    const attempt = async (token, offset) => {
      const browser = client();
      browser.cookies.set("qc_mfa", token);
      return json(base, "POST", "/api/auth/2fa/login", { token: code(offset) }, browser);
    };
    const untyped = await attempt(jwt.sign({ id: String(user._id), v: 0 }, process.env.JWT_SECRET, { expiresIn: "5m" }), -30);
    assert.equal(untyped.status, 401);
    assert.equal(untyped.data.error.code, "MFA_EXPIRED");
    const wrongSecret = await attempt(jwt.sign({ id: String(user._id), v: 0, typ: "mfa" }, WRONG_SECRET, { expiresIn: "5m" }), -30);
    assert.equal(wrongSecret.status, 401);
    assert.equal(wrongSecret.data.error.code, "MFA_EXPIRED");
    // Control: the proper 2FA cookie with the same code signs in.
    const typed = await attempt(jwt.sign({ id: String(user._id), v: 0, typ: "mfa" }, process.env.JWT_SECRET, { expiresIn: "5m" }), 0);
    assert.equal(typed.status, 200, JSON.stringify(typed.data));
    assert.equal(typed.data.signedIn, true);
  });
});
