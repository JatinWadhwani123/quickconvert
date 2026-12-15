// End-to-end sign-in in a real headless browser (Edge/Chrome over DevTools; the
// suite is skipped when none is installed). It drives the actual pages and
// checks what a user and an attacker's script would see:
//   register → dashboard (profile, devices, email verification, 2FA, teams) →
//   log out → log in with 2FA → invite flow → an old login token is deleted and
//   signs nobody in (Security-1) → Google sign-in (Google replaced by a stub),
// with no CSP violations, no token in browser storage and an HttpOnly cookie
// that page JavaScript cannot read.
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
// helpers.js removed Google credentials; dummy ones (test-only) let the Google
// routes run. Google itself is replaced by a stub strategy below.
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
const speakeasy = require("speakeasy");
const jwt = require("jsonwebtoken");
const mailer = require("../utils/mailer");
const { findBrowser, launchBrowser, sleep } = require("./browser");

const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });
const lastCode = email => [...sent].reverse().find(m => m.to === email).html.match(/>(\d{6})</)[1];

const browserPath = findBrowser();

describe("sign-in in a real browser", { skip: browserPath ? false : "no Edge/Chrome found (set QC_BROWSER)" }, () => {
  let fakeDb;
  let base;
  let close;
  let b;
  const owner = "owner-e2e@example.com";
  const password = "correct horse 1";
  let secret;
  let inviteLink;

  before(async () => {
    fakeDb = helpers.installFakeDb();
    ({ base, close } = await helpers.startServer());
    b = await launchBrowser();
  });

  after(async () => {
    await b?.close();
    await close();
    fakeDb.restore();
    await require("../services/jobPool").getPool().close();
  });

  const cookies = async () => (await b.send("Network.getCookies", { urls: [base] })).cookies;
  const text = id => b.evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ""`);
  const fill = (id, value) => b.evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const submit = id => b.evaluate(`document.getElementById(${JSON.stringify(id)}).requestSubmit(); true`);
  const click = id => b.evaluate(`document.getElementById(${JSON.stringify(id)}).click(); true`);
  const path = () => b.evaluate("location.pathname");

  it("registers and lands on the dashboard with an HttpOnly session cookie", async () => {
    await b.navigate(`${base}/register`);
    await fill("email", owner);
    await fill("password", password);
    await submit("registerForm");
    await b.waitFor("location.pathname === '/dashboard'");
    await b.waitFor(`document.getElementById("userEmail2").textContent === ${JSON.stringify(owner)}`);

    const jar = await cookies();
    const sid = jar.find(c => c.name === "qc_sid");
    assert.ok(sid, "session cookie present");
    assert.equal(sid.httpOnly, true);
    assert.equal(sid.sameSite, "Lax");
    assert.equal(sid.path, "/");
  });

  it("page JavaScript cannot read the session cookie, and nothing is in browser storage", async () => {
    const seen = await b.evaluate(`({ cookie: document.cookie, local: JSON.stringify(localStorage), session: JSON.stringify(sessionStorage) })`);
    const sid = (await cookies()).find(c => c.name === "qc_sid").value;
    assert.doesNotMatch(seen.cookie, /qc_sid/);
    assert.ok(!seen.cookie.includes(sid));
    assert.match(seen.cookie, /qc_signed_in=1/, "only the authority-free hint is visible");
    assert.ok(!seen.local.includes(sid) && !seen.session.includes(sid));
    assert.doesNotMatch(seen.local, /token|eyJ/, "no JWT in localStorage");
  });

  it("a script on the page cannot change the account without the CSRF token", async () => {
    const status = await b.evaluate(`fetch("/api/auth/update", { method: "PUT", headers: { "Content-Type": "application/json", "X-CSRF-Token": "guess" }, body: JSON.stringify({ name: "x" }) }).then(r => r.status)`);
    assert.equal(status, 403);
  });

  it("updates the profile and lists this browser under signed-in devices", async () => {
    await fill("userName", "Asha");
    await click("updateProfileBtn");
    await b.waitFor(`document.getElementById("updateMsg").textContent === "Profile updated."`);
    await b.waitFor(`document.getElementById("devicesList").textContent.includes("(this browser)")`);
    assert.equal(await b.evaluate(`document.querySelectorAll("#devicesList li").length`), 1);
  });

  it("verifies the email address through the dashboard", async () => {
    await click("emailVerifySendBtn");
    await b.waitFor(`!document.getElementById("emailVerifyForm").hidden`);
    await fill("emailVerifyCode", lastCode(owner));
    await submit("emailVerifyForm");
    await b.waitFor(`document.getElementById("emailVerifyMsg").textContent === "Email address verified."`);
    // The session id was rotated; the page keeps working with the new cookie.
    await fill("userName", "Asha K");
    await click("updateProfileBtn");
    await b.waitFor(`document.getElementById("updateMsg").textContent === "Profile updated."`);
  });

  it("turns on 2FA; the page keeps working after the session is reissued", async () => {
    await click("twoFactorStartBtn");
    await b.waitFor(`document.getElementById("twoFactorSecret").textContent.length > 10`);
    secret = await text("twoFactorSecret");
    await fill("twoFactorCode", speakeasy.totp({ secret, encoding: "base32" }));
    await submit("twoFactorVerifyForm");
    await b.waitFor(`document.getElementById("twoFactorTitle").textContent === "Two-factor authentication is on"`);
    await click("createTeamBtn"); // empty name → validation message, proves the page is responsive
    await fill("teamName", "Design");
    await click("createTeamBtn");
    await b.waitFor(`document.getElementById("teamMsg").textContent === "Team created."`);
  });

  it("creates an invite link from the team card", async () => {
    await b.evaluate(`(() => {
      const card = document.querySelector(".qc-team-card");
      card.querySelector("input[type=email]").value = "member-e2e@example.com";
      card.querySelector("button").click();
      return true;
    })()`);
    const link = await b.waitFor(`document.querySelector(".qc-copy-row input")?.value`);
    assert.match(link, /\/join-team\?token=[a-f0-9]{64}$/);
    // Links name the public site (SITE_URL); open it on the test server, never the live site.
    const url = new URL(link);
    inviteLink = base + url.pathname + url.search;
  });

  it("logs out: the server-side session is gone and the old cookie no longer works", async () => {
    const sid = (await cookies()).find(c => c.name === "qc_sid").value;
    await click("logoutBtn");
    await b.waitFor("location.pathname === '/'");
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"), "cookie removed");
    const replay = await fetch(`${base}/api/me`, { headers: { Cookie: `qc_sid=${sid}` } });
    assert.equal(replay.status, 401, "a copy of the old cookie is useless");
    await b.waitFor(`getComputedStyle(document.getElementById("loginBtn")).display !== "none"`);
  });

  it("logs in with the password and the 2FA code", async () => {
    await b.navigate(`${base}/login`);
    await fill("email", owner);
    await fill("password", password);
    await submit("loginForm");
    await b.waitFor(`!document.getElementById("mfaPanel").hidden`);
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"), "no session before the second factor");
    const pending = (await cookies()).find(c => c.name === "qc_mfa");
    assert.ok(pending && pending.httpOnly, "pending-2FA proof is an HttpOnly cookie");
    await sleep(50);
    // A code from the next time step, since the current one was used to enable 2FA.
    await fill("mfaCode", speakeasy.totp({ secret, encoding: "base32", time: Math.floor(Date.now() / 1000) + 30 }));
    await submit("mfaPanel");
    await b.waitFor("location.pathname === '/dashboard'");
    await b.waitFor(`document.getElementById("userEmail2").textContent === ${JSON.stringify(owner)}`);
  });

  it("nav on a tool page shows the signed-in state and logs out", async () => {
    await b.navigate(`${base}/merge-pdf`);
    await b.waitFor(`getComputedStyle(document.getElementById("logoutBtn")).display !== "none"`);
    assert.equal(await b.evaluate(`getComputedStyle(document.getElementById("loginBtn")).display`), "none");
    await click("logoutBtn");
    await b.waitFor("location.pathname === '/'");
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"));
  });

  it("invite link: asks to sign in, then returns to the invite after registering", async () => {
    await b.navigate(inviteLink);
    await b.waitFor(`document.getElementById("status").textContent.startsWith("Log in (or create an account)")`, 15000, await text("status"));
    await b.evaluate(`[...document.querySelectorAll("#actions a")].find(a => a.textContent === "Create account").click(); true`);
    await b.waitFor("location.pathname === '/register' && document.readyState === 'complete'");
    await fill("email", "member-e2e@example.com");
    await fill("password", password);
    await submit("registerForm");
    await b.waitFor("location.pathname === '/join-team'");
    // Signed in now; the invite needs a verified address first.
    await b.waitFor(`document.getElementById("status").textContent.includes("Verify your email address")`);
  });

  it("Stage 7.4: /join-team without a token, signed in, explains and links to the teams section", async () => {
    const before = b.events.filter(e => e.method === "Network.requestWillBeSent" && new URL(e.params.request.url).pathname === "/api/team/join").length;
    await b.navigate(`${base}/join-team`);
    await b.waitFor(`document.querySelector("#actions a") !== null`, 10000, await text("status"));
    assert.equal(await text("status"), "Team invites come as a link from a team owner. Open the full link you were sent, or ask the owner for a new one.");
    assert.deepEqual(await b.evaluate(`[...document.querySelectorAll("#actions a")].map(a => [a.getAttribute("href"), a.textContent])`), [["/dashboard#teams", "Go to your teams"]]);
    const after = b.events.filter(e => e.method === "Network.requestWillBeSent" && new URL(e.params.request.url).pathname === "/api/team/join").length;
    assert.equal(after, before, "nothing is joined without a token");
  });

  it("Security-1: a login token left in localStorage by the old site is deleted and signs nobody in", async () => {
    await b.send("Network.clearBrowserCookies");
    const user = fakeDb.users().find(u => u.email === owner);
    // The pre-cookie format ({ id } only), signed with this test server's secret.
    const legacy = jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET, { expiresIn: "7d" });
    await b.navigate(`${base}/about`);
    await b.evaluate(`localStorage.setItem("token", ${JSON.stringify(legacy)}); true`);
    const requestsBefore = b.events.length;
    await b.navigate(`${base}/split-pdf`);
    await sleep(500);
    assert.equal(await b.evaluate(`localStorage.getItem("token")`), null, "old token deleted");
    assert.equal(await b.evaluate(`getComputedStyle(document.getElementById("logoutBtn")).display`), "none", "still signed out");
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"), "no session cookie");
    const sentTo = b.events.slice(requestsBefore).filter(e => e.method === "Network.requestWillBeSent").map(e => e.params.request);
    assert.ok(!sentTo.some(r => /session\/upgrade/.test(r.url)), "no token exchange is attempted");
    assert.ok(!sentTo.some(r => Object.keys(r.headers || {}).some(h => h.toLowerCase() === "authorization")), "no Authorization header sent");
  });

  it("no page visited raised a CSP violation or a script error", async () => {
    for (const page of ["/", "/contact", "/about", "/privacy", "/pdf-to-word", "/word-to-pdf", "/pdf-to-jpg", "/compress-image"]) {
      await b.navigate(base + page);
    }
    await sleep(300);
    assert.deepEqual(b.problems(), []);
    // Every page the browser opened was served by the test server.
    const hosts = new Set(b.events.filter(e => e.method === "Page.frameNavigated" && !e.params.frame.parentId).map(e => new URL(e.params.frame.url).host));
    assert.deepEqual([...hosts].filter(host => host !== new URL(base).host), []);
    assert.ok(await path());
  });

  // Runs last: the redirect to Google is blocked in this browser (it never leaves the
  // machine), which leaves an error page the check above would count.
  it("signs in with Google (stubbed) and lands on the dashboard with an HttpOnly session", async () => {
    const Strategy = require("passport-strategy");
    const { passport, configurePassport } = require("../config/passport");
    assert.equal(configurePassport(), true);
    class StubGoogle extends Strategy {
      constructor() { super(); this.name = "google"; }
      authenticate(req) {
        return req.query.code === "e2e-google"
          ? this.success({ id: "g-e2e", displayName: "Google E2E", emails: [{ value: "google-e2e@example.com", verified: true }] })
          : this.fail();
      }
    }
    passport.use("google", new StubGoogle());

    await b.send("Network.clearBrowserCookies");
    const blockedBefore = b.blocked.length;
    await b.navigate(`${base}/auth/google`);
    const toGoogle = b.blocked.slice(blockedBefore).map(u => new URL(u)).find(u => u.hostname === "accounts.google.com");
    assert.ok(toGoogle, "redirected to Google (blocked here, never sent)");
    const state = toGoogle.searchParams.get("state");
    assert.ok(state && state.length >= 40);
    // The state cookie is scoped to Path=/auth/google, so look it up there.
    const stateCookies = (await b.send("Network.getCookies", { urls: [`${base}/auth/google/callback`] })).cookies;
    assert.ok(stateCookies.some(c => c.name === "qc_oauth_state" && c.httpOnly), "state cookie kept by the browser");

    await b.navigate(`${base}/auth/google/callback?code=e2e-google&state=${encodeURIComponent(state)}`);
    await b.waitFor("location.pathname === '/dashboard'");
    await b.waitFor(`getComputedStyle(document.getElementById("logoutBtn")).display !== "none"`);
    assert.ok((await cookies()).some(c => c.name === "qc_sid" && c.httpOnly), "HttpOnly cookie session");
    assert.ok(!(await b.evaluate("location.href")).includes("token"), "no credential in the URL");
    assert.equal(await b.evaluate(`localStorage.length + sessionStorage.length`), 0, "nothing in browser storage");
    assert.ok(fakeDb.users().some(u => u.email === "google-e2e@example.com" && u.googleId === "g-e2e"), "account created and bound to the Google id");
  });
});
