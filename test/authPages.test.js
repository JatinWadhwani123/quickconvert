// Phase 3: login and register pages, in a real headless browser against the isolated
// test server with the in-memory test database (helpers.installFakeDb), so no real
// account or database is touched. Google and e-mail keys are removed by helpers.js:
// "Continue with Google" exercises the real /auth/google route, which answers
// "not available" locally; Google is never contacted.
// Covers: layout at five widths (brand panel beside the form on desktop, form first on
// small screens), teal actions with no legacy red, password show/hide with its state
// announced, empty and too-short input marked invalid with focus on the first problem
// and no request sent, real registration and sign-in (HttpOnly cookie, redirect),
// wrong password with the server's message at the top of the form, signed-in visitors
// redirected, Google errors from the query string, the reset and two-factor panels,
// keyboard order and focus, and no page errors, CSP violations or outside responses.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1024, 1280, 1440];
const VIEWS = [
  { name: "login", path: "/login" },
  { name: "login: reset", path: "/login", open: "forgotBtn" },
  { name: "login: two-factor", path: "/login?mfa=1" },
  { name: "register", path: "/register" }
];
const PASSWORD = "correct horse battery";

describe("login and register pages in a real browser", { skip, timeout: 300_000 }, () => {
  let base;
  let close;
  let fakeDb;
  let b;

  before(async () => {
    fakeDb = helpers.installFakeDb();
    ({ base, close } = await helpers.startServer());
    b = await launchBrowser();
  });

  after(async () => {
    await b?.close();
    await close?.();
    fakeDb?.restore();
  });

  const $ = (id, prop) => b.evaluate(`document.getElementById(${JSON.stringify(id)})?.${prop}`);
  const fill = (id, value) => b.evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const cookies = async () => (await b.send("Network.getCookies", { urls: [base] })).cookies;
  const posts = path => b.events.filter(e => e.method === "Network.requestWillBeSent" && e.params.request.method === "POST" && new URL(e.params.request.url).pathname === path).length;
  const key = async (name, code, vk) => {
    for (const type of ["keyDown", "keyUp"]) {
      await b.send("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && name === "Enter" ? { text: "\r" } : {}) });
    }
    await sleep(80);
  };
  const tab = () => key("Tab", "Tab", 9);

  async function open(path, width = 1280) {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await b.navigate(base + path);
    await sleep(200);
  }

  // Signs this browser out by dropping its cookies (the test session simply ends).
  const signOut = () => b.send("Network.clearBrowserCookies");

  /* ---------------------------------------------------------------- layout */

  for (const width of WIDTHS) {
    it(`at ${width}px every view fits, uses teal actions and keeps the form first on small screens`, async () => {
      const problems = [];
      for (const view of VIEWS) {
        await open(view.path, width);
        if (view.open) {
          await b.evaluate(`document.getElementById(${JSON.stringify(view.open)}).click(), true`);
          await sleep(100);
        }
        const s = await b.evaluate(`(() => {
          const card = document.querySelector(".qc-auth-card").getBoundingClientRect();
          const aside = document.querySelector(".qc-auth-aside").getBoundingClientRect();
          const panel = [...document.querySelectorAll("#loginPanel, #otpPanel, #mfaPanel, .qc-auth-card")].find(p => !p.hidden && p.getClientRects().length && p.id) || document.querySelector(".qc-auth-card");
          const submit = [...panel.querySelectorAll(".qc-auth-submit:not(.qc-secondary-submit)")].find(el => el.getClientRects().length);
          const targets = [...document.querySelectorAll(".qc-auth-card a, .qc-auth-card button, .qc-auth-card input")]
            .filter(el => el.getClientRects().length && !el.closest("p"))
            .map(el => ({ id: el.id || el.className || el.textContent.trim(), r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.height < 40 || r.width < 40).map(({ id, r }) => id + " " + Math.round(r.width) + "x" + Math.round(r.height));
          const outside = [...document.querySelectorAll("main *")].filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < -0.5 || r.right > innerWidth + 0.5); }).length;
          return {
            scrollWidth: document.documentElement.scrollWidth, innerWidth, outside, targets,
            card: { left: card.left, right: card.right, top: card.top }, aside: { left: aside.left, top: aside.top },
            submitBg: getComputedStyle(submit).backgroundColor,
            primary: (() => { const d = document.createElement("div"); d.style.color = "var(--color-primary)"; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; })()
          };
        })()`);
        const where = `${view.name} @${width}`;
        if (s.scrollWidth > s.innerWidth) problems.push(`${where}: scrollWidth ${s.scrollWidth}`);
        if (s.outside) problems.push(`${where}: ${s.outside} elements outside the window`);
        if (s.card.left < 0 || s.card.right > width) problems.push(`${where}: card outside the window`);
        if (s.submitBg !== s.primary) problems.push(`${where}: main button ${s.submitBg}, expected ${s.primary}`);
        if (s.targets.length) problems.push(`${where}: small targets ${s.targets.join(", ")}`);
        if (width >= 960) {
          if (!(s.aside.left < s.card.left && Math.abs(s.aside.top) < 1)) problems.push(`${where}: brand panel should be on the left`);
        } else if (!(s.card.top < s.aside.top)) {
          problems.push(`${where}: the form should come before the brand panel`);
        }
      }
      assert.deepEqual(problems, []);
    });
  }

  it("fields show a teal focus ring, not the old red one", async () => {
    await open("/login");
    await b.evaluate(`document.getElementById("email").focus(), true`);
    await sleep(250);
    const s = await b.evaluate(`(() => { const st = getComputedStyle(document.getElementById("email")); const d = document.createElement("div"); d.style.color = "var(--color-primary)"; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return { border: st.borderTopColor, label: getComputedStyle(document.querySelector('label[for="email"]')).color, primary: c }; })()`);
    assert.equal(s.border, s.primary);
    const [r, g] = s.label.match(/\d+/g).map(Number);
    assert.ok(!(r > 150 && r > g + 60), `label colour ${s.label} is not red`);
  });

  /* ---------------------------------------------------- password visibility */

  for (const path of ["/login", "/register"]) {
    it(`${path}: the show/hide button reveals and hides the password and says which it will do`, async () => {
      await open(path);
      await fill("password", "secret-value");
      const state = async () => ({ type: await $("password", "type"), pressed: await b.evaluate(`document.getElementById("togglePassBtn").getAttribute("aria-pressed")`), label: await b.evaluate(`document.getElementById("togglePassBtn").getAttribute("aria-label")`) });
      assert.deepEqual(await state(), { type: "password", pressed: "false", label: "Show password" });
      await b.evaluate(`document.getElementById("togglePassBtn").focus(), true`);
      await key("Enter", "Enter", 13);
      assert.deepEqual(await state(), { type: "text", pressed: "true", label: "Hide password" });
      await key(" ", "Space", 32);
      assert.deepEqual(await state(), { type: "password", pressed: "false", label: "Show password" });
      assert.equal(await $("password", "value"), "secret-value", "the value is kept");
    });
  }

  /* -------------------------------------------------------------- validation */

  it("login: empty fields are marked, the first gets focus, and nothing is sent", async () => {
    await open("/login");
    const before = posts("/api/login");
    await b.evaluate(`document.getElementById("loginForm").requestSubmit(), true`);
    const s = await b.evaluate(`({
      text: document.getElementById("errorBox").textContent, role: document.getElementById("errorBox").getAttribute("role"),
      atTop: document.querySelector("#loginPanel .qc-auth-heading").nextElementSibling?.id,
      email: document.getElementById("email").getAttribute("aria-invalid"), password: document.getElementById("password").getAttribute("aria-invalid"),
      focused: document.activeElement.id
    })`);
    assert.deepEqual(s, { text: "Enter your email and password.", role: "alert", atTop: "errorBox", email: "true", password: "true", focused: "email" });
    assert.equal(posts("/api/login"), before);
    await fill("email", "someone@example.com");
    assert.equal(await b.evaluate(`document.getElementById("email").getAttribute("aria-invalid")`), null, "typing clears the mark");
  });

  it("register: empty and too-short passwords are explained next to the field, and nothing is sent", async () => {
    await open("/register");
    const before = posts("/api/register");
    await b.evaluate(`document.getElementById("registerForm").requestSubmit(), true`);
    assert.deepEqual(await b.evaluate(`({ text: document.getElementById("status").textContent, focused: document.activeElement.id, email: document.getElementById("email").getAttribute("aria-invalid") })`),
      { text: "Enter your email and password.", focused: "email", email: "true" });
    await fill("email", "new@example.com");
    await fill("password", "short");
    await b.evaluate(`document.getElementById("registerForm").requestSubmit(), true`);
    const s = await b.evaluate(`({
      text: document.getElementById("status").textContent, kind: document.getElementById("status").className,
      focused: document.activeElement.id, invalid: document.getElementById("password").getAttribute("aria-invalid"),
      describedBy: document.getElementById(document.getElementById("password").getAttribute("aria-describedby"))?.textContent
    })`);
    assert.deepEqual(s, { text: "Use at least 8 characters for your password.", kind: "status qc-status error", focused: "password", invalid: "true", describedBy: "Use at least 8 characters." });
    assert.equal(posts("/api/register"), before);
  });

  /* ---------------------------------------------- real accounts (fake DB) */

  it("registers a test account: redirect to the dashboard with an HttpOnly cookie", async () => {
    await signOut();
    await open("/register");
    await fill("email", "stage9@example.com");
    await fill("password", PASSWORD);
    await b.evaluate(`document.getElementById("registerForm").requestSubmit(), true`);
    await b.waitFor("location.pathname === '/dashboard'", 15_000);
    const sid = (await cookies()).find(c => c.name === "qc_sid");
    assert.ok(sid && sid.httpOnly, "HttpOnly session cookie");
  });

  it("a signed-in visitor is sent on from /login and /register", async () => {
    await open("/login");
    await b.waitFor("location.pathname === '/dashboard'", 10_000);
    await open("/register");
    await b.waitFor("location.pathname === '/dashboard'", 10_000);
  });

  it("a wrong password shows the server's message at the top of the form and re-enables the button", async () => {
    await signOut();
    await open("/login");
    await fill("email", "stage9@example.com");
    await fill("password", "not the password");
    await b.evaluate(`document.getElementById("loginForm").requestSubmit(), true`);
    await b.waitFor(`document.getElementById("errorBox").textContent.length > 0`, 10_000);
    const s = await b.evaluate(`({
      text: document.getElementById("errorBox").textContent, shown: getComputedStyle(document.getElementById("errorBox")).display !== "none",
      atTop: document.querySelector("#loginPanel .qc-auth-heading").nextElementSibling?.id,
      disabled: document.getElementById("loginBtn").disabled, busy: document.getElementById("loginBtn").getAttribute("aria-busy"), path: location.pathname
    })`);
    assert.ok(s.text && !/stage9@example\.com/.test(s.text), `a generic message: ${s.text}`);
    assert.deepEqual({ ...s, text: undefined }, { text: undefined, shown: true, atTop: "errorBox", disabled: false, busy: "false", path: "/login" });
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"), "no session");
  });

  it("signs in with the right password and lands on the dashboard", async () => {
    await open("/login");
    await fill("email", "stage9@example.com");
    await fill("password", PASSWORD);
    await b.evaluate(`document.getElementById("loginForm").requestSubmit(), true`);
    await b.waitFor("location.pathname === '/dashboard'", 15_000);
    assert.ok((await cookies()).some(c => c.name === "qc_sid" && c.httpOnly));
    await signOut();
  });

  /* ---------------------------------------------------- Google, reset, 2FA */

  it("Continue with Google uses the existing route; unavailable locally, the page says so", async () => {
    await open("/login");
    assert.equal(await b.evaluate(`document.querySelector(".qc-google-btn").getAttribute("href")`), "/auth/google");
    await open("/register");
    assert.equal(await b.evaluate(`document.querySelector(".qc-google-btn").getAttribute("href")`), "/auth/google");
    await b.evaluate(`document.querySelector(".qc-google-btn").click(), true`);
    await b.waitFor(`location.pathname === "/login" && document.getElementById("errorBox").textContent.length > 0`, 10_000);
    assert.equal(await $("errorBox", "textContent"), "Google sign-in is not available right now. Please use email and password.");
    assert.equal(await b.evaluate("location.search"), "", "the error is removed from the address bar");
  });

  it("Google errors from the query string and ?mfa=1 still work", async () => {
    await open("/login?error=google_cancelled");
    assert.equal(await $("errorBox", "textContent"), "Google sign-in was canceled.");
    await open("/login?mfa=1");
    assert.deepEqual(await b.evaluate(`({ mfa: document.getElementById("mfaPanel").hidden, login: document.getElementById("loginPanel").hidden, focused: document.activeElement.id })`),
      { mfa: false, login: true, focused: "mfaCode" });
    await b.evaluate(`document.getElementById("mfaPanel").requestSubmit(), true`);
    assert.deepEqual(await b.evaluate(`({ text: document.getElementById("errorBox").textContent, invalid: document.getElementById("mfaCode").getAttribute("aria-invalid"), atTop: document.querySelector("#mfaPanel .qc-reset-copy").nextElementSibling?.id })`),
      { text: "Enter the 6-digit code.", invalid: "true", atTop: "errorBox" });
  });

  it("Forgot password opens the reset panel with the email carried over; Back returns", async () => {
    await open("/login");
    await fill("email", "stage9@example.com");
    await b.evaluate(`document.getElementById("forgotBtn").click(), true`);
    assert.deepEqual(await b.evaluate(`({ reset: document.getElementById("otpPanel").hidden, email: document.getElementById("otpEmail").value, focused: document.activeElement.id })`),
      { reset: false, email: "stage9@example.com", focused: "otpEmail" });
    await b.evaluate(`document.getElementById("resetBtn").click(), true`);
    assert.deepEqual(await b.evaluate(`({ text: document.getElementById("errorBox").textContent, otp: document.getElementById("otpCode").getAttribute("aria-invalid"), focused: document.activeElement.id })`),
      { text: "Fill in all password reset fields.", otp: "true", focused: "otpCode" });
    await b.evaluate(`document.getElementById("backBtn").click(), true`);
    assert.deepEqual(await b.evaluate(`({ login: document.getElementById("loginPanel").hidden, focused: document.activeElement.id, message: document.getElementById("errorBox").textContent })`),
      { login: false, focused: "email", message: "" });
  });

  /* ------------------------------------------- password reset (Stage 7.3) */

  const openReset = async (width = 1280) => {
    await open("/login", width);
    await b.evaluate(`document.getElementById("forgotBtn").click(), true`);
  };

  it("reset: one eye shows and hides both new-password boxes and says which it will do", async () => {
    await openReset();
    await fill("newPass", "first-value");
    await fill("newPassConfirm", "second-value");
    const state = async () => b.evaluate(`(() => { const btn = document.getElementById("toggleNewPassBtn");
      return { a: document.getElementById("newPass").type, b: document.getElementById("newPassConfirm").type,
        pressed: btn.getAttribute("aria-pressed"), label: btn.getAttribute("aria-label"), controls: btn.getAttribute("aria-controls") }; })()`);
    assert.deepEqual(await state(), { a: "password", b: "password", pressed: "false", label: "Show new passwords", controls: "newPass newPassConfirm" });
    await b.evaluate(`document.getElementById("toggleNewPassBtn").focus(), true`);
    await key("Enter", "Enter", 13);
    assert.deepEqual(await state(), { a: "text", b: "text", pressed: "true", label: "Hide new passwords", controls: "newPass newPassConfirm" });
    await key(" ", "Space", 32);
    assert.deepEqual(await state(), { a: "password", b: "password", pressed: "false", label: "Show new passwords", controls: "newPass newPassConfirm" });
    assert.deepEqual([await $("newPass", "value"), await $("newPassConfirm", "value")], ["first-value", "second-value"], "values are kept");
  });

  it("reset: both fields are labelled and the rule matches the server (8 to 128 characters)", async () => {
    await openReset();
    const s = await b.evaluate(`(() => {
      const a = document.getElementById("newPass"), c = document.getElementById("newPassConfirm");
      return { a: a.labels[0]?.textContent.trim(), c: c.labels[0]?.textContent.trim(), hint: document.getElementById(a.getAttribute("aria-describedby"))?.textContent.trim(),
        auto: [a.autocomplete, c.autocomplete] };
    })()`);
    assert.deepEqual(s, { a: "New password", c: "Confirm new password", hint: "Use 8 to 128 characters.", auto: ["new-password", "new-password"] });
  });

  it("reset: a short password or two different passwords are explained, marked and focused, and nothing is sent", async () => {
    await openReset();
    const before = posts("/api/reset/verify-reset");
    await fill("otpEmail", "someone@example.com");
    await fill("otpCode", "123456");
    const attempt = () => b.evaluate(`(document.getElementById("resetBtn").click(), {
      text: document.getElementById("errorBox").textContent, role: document.getElementById("errorBox").getAttribute("role"),
      a: document.getElementById("newPass").getAttribute("aria-invalid"), c: document.getElementById("newPassConfirm").getAttribute("aria-invalid"),
      focused: document.activeElement.id })`);

    await fill("newPass", "short");
    await fill("newPassConfirm", "short");
    assert.deepEqual(await attempt(), { text: "Use 8 to 128 characters.", role: "alert", a: "true", c: null, focused: "newPass" });

    await fill("newPass", "x".repeat(129));
    await fill("newPassConfirm", "x".repeat(129));
    assert.equal((await attempt()).text, "Use 8 to 128 characters.");

    await fill("newPass", "long enough 1");
    await fill("newPassConfirm", "long enough 2");
    assert.deepEqual(await attempt(), { text: "The two passwords don't match. Type the same new password in both boxes.", role: "alert", a: null, c: "true", focused: "newPassConfirm" });

    await fill("newPassConfirm", "");
    assert.deepEqual(await attempt(), { text: "Fill in all password reset fields.", role: "alert", a: null, c: "true", focused: "newPassConfirm" });
    await sleep(200);
    assert.equal(posts("/api/reset/verify-reset"), before, "no request was sent");
  });

  it("reset: the full flow in the browser, then the new password signs in", async () => {
    // The test server has no email service (Send OTP answers 503 here; sending the code is
    // covered in auth.test.js), so the test sets a known code the way the server stores
    // codes: a SHA-256 hash, a 10-minute expiry and no attempts used.
    const { sha256 } = require("../utils/tokens");
    await signOut();
    const address = "reset-flow@example.com";
    assert.equal((await helpers.json(base, "POST", "/api/register", { email: address, password: "old password 1" }, helpers.client())).status, 201);
    await openReset();
    await fill("otpEmail", address);
    fakeDb.updateUser(address, { resetOTP: sha256("246810"), otpExpiry: new Date(Date.now() + 600_000), otpAttempts: 0 });
    await fill("otpCode", "246810");
    await fill("newPass", "new password 22");
    await fill("newPassConfirm", "new password 22");
    await b.evaluate(`document.getElementById("resetBtn").click(), true`);
    for (let i = 0; i < 50 && await $("loginPanel", "hidden"); i += 1) await sleep(100);
    assert.deepEqual(await b.evaluate(`({ login: document.getElementById("loginPanel").hidden, email: document.getElementById("email").value,
      text: document.getElementById("errorBox").textContent, kind: document.getElementById("errorBox").dataset.kind })`),
      { login: false, email: address, text: "Password reset. You can log in now.", kind: "success" });
    const lastReset = b.events.filter(e => e.method === "Network.requestWillBeSent" && new URL(e.params.request.url).pathname === "/api/reset/verify-reset").pop();
    assert.deepEqual(Object.keys(JSON.parse(lastReset.params.request.postData)).sort(), ["confirmPassword", "email", "newPassword", "otp"]);
    assert.equal((await helpers.json(base, "POST", "/api/login", { email: address, password: "new password 22" }, helpers.client())).status, 200);
    assert.equal((await helpers.json(base, "POST", "/api/login", { email: address, password: "old password 1" }, helpers.client())).status, 400);
  });

  it("reset: Tab moves through the reset panel in reading order with visible focus", async () => {
    await openReset();
    await b.evaluate(`document.activeElement?.blur(); window.getSelection().removeAllRanges(); document.getElementById("otpPanel").querySelector("h2").setAttribute("tabindex", "-1"); document.getElementById("otpPanel").querySelector("h2").focus(); true`);
    const order = [];
    for (let i = 0; i < 8; i += 1) {
      await tab();
      order.push(await b.evaluate(`(() => { const el = document.activeElement; const st = getComputedStyle(el); return { name: el.id, visible: st.outlineStyle !== "none" || st.boxShadow !== "none" }; })()`));
    }
    assert.deepEqual(order.map(o => o.name), ["otpEmail", "sendOtpBtn", "otpCode", "newPass", "toggleNewPassBtn", "newPassConfirm", "resetBtn", "backBtn"]);
    assert.deepEqual(order.filter(o => !o.visible), [], "every stop shows focus");
  });

  /* ---------------------------------------------------------------- keyboard */

  it("login: Tab moves through the page in reading order with visible focus", async () => {
    await open("/login");
    await b.evaluate(`document.activeElement?.blur(); window.getSelection().removeAllRanges(); true`);
    const order = [];
    for (let i = 0; i < 8; i += 1) {
      await tab();
      order.push(await b.evaluate(`(() => { const el = document.activeElement; const st = getComputedStyle(el); return { name: el.id || el.className.split(" ")[0] || el.getAttribute("href"), visible: st.outlineStyle !== "none" || st.boxShadow !== "none" }; })()`));
    }
    assert.deepEqual(order.map(o => o.name), ["qc-auth-brand", "qc-google-btn", "email", "password", "togglePassBtn", "forgotBtn", "loginBtn", "/register"].map(n => n === "/register" ? "/register" : n));
    assert.deepEqual(order.filter(o => !o.visible), [], "every stop shows focus");
  });

  it("register: Tab order and the Terms, Privacy and Login links are kept", async () => {
    await open("/register");
    const links = await b.evaluate(`[...document.querySelectorAll(".qc-auth-footer a")].map(a => a.getAttribute("href"))`);
    assert.deepEqual(links, ["/terms", "/privacy", "/login"]);
    await b.evaluate(`document.activeElement?.blur(); true`);
    const order = [];
    for (let i = 0; i < 6; i += 1) {
      await tab();
      order.push(await b.evaluate(`document.activeElement.id || document.activeElement.className.split(" ")[0]`));
    }
    assert.deepEqual(order, ["qc-auth-brand", "qc-google-btn", "email", "password", "togglePassBtn", "registerBtn"]);
  });

  /* ------------------------------------------------------------------ errors */

  it("no page errors, console errors, CSP violations or responses from outside the machine", () => {
    assert.deepEqual(b.problems(), []);
    const consoleErrors = b.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
    assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
    const external = b.events.filter(e => e.method === "Network.responseReceived" && !isLocal(e.params.response.url));
    assert.deepEqual(external.map(e => e.params.response.url), []);
  });
});
