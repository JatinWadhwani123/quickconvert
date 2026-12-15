// Phase 3: the redesigned dashboard, in a real headless browser against the isolated
// test server with the in-memory test database (helpers.installFakeDb). No real account,
// database or outside service is used.
// Covers: signed-out redirect; account facts on the overview match /api/me (nothing
// invented: no tool count, usage numbers, history or plan claims); Activity and Plans
// say plainly that they are not available and contain no controls; hidden forms stay
// hidden; every sidebar and in-page link shows exactly one section, updates the title,
// aria-current and address, and moves focus; deep links; the ten tool links and other
// destinations answer; profile and team changes update the overview; keyboard order;
// layout at five widths; sign-out ends the session; no page errors, CSP violations or
// outside responses. Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1024, 1280, 1440];
const SECTIONS = ["overview", "profile", "security", "teams", "activity", "settings", "plans"];
const TITLES = ["Overview", "Profile", "Security", "Teams", "Activity", "Settings", "Plans"];
const TOOLS = ["/image-to-pdf", "/word-to-pdf", "/pdf-to-word", "/pdf-to-jpg", "/pdf-to-png", "/compress-pdf", "/compress-image", "/image-resizer", "/merge-pdf", "/split-pdf", "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark"];
const EMAIL = "dashboard@example.com";
// Invented figures the dashboard must never show (the old fake "11 tools" count among them).
const INVENTED = /Available tools|Account status|\b11\b|Upgrade options/;
// The Security section lists each signed-in device as "Signed in <date, time> · last active <date, time>".
// Those are real dates and times, so on the 11th of a month or between 11:00 and 11:59 they contain an
// honest "11". Only that exact line is removed before the INVENTED check; every other "11" still fails it.
const STAMP = String.raw`[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s?[AP]M`;
const SESSION_TIMES = new RegExp(`Signed in ${STAMP}(?: · last active ${STAMP})?`, "g");
const withoutSessionTimes = text => text.replace(SESSION_TIMES, "");

describe("the invented-figures check ignores only the device sign-in times", () => {
  it("an invented 11 still fails, with or without a session time next to it", () => {
    for (const text of [
      "Overview 11",
      "You have 11 tools",
      "Available tools",
      "Signed in Dec 11, 2026, 11:18 AM · last active Dec 11, 2026, 11:18 AM 11 tools"
    ]) assert.match(withoutSessionTimes(text), INVENTED, text);
  });

  it("a real sign-in date or time containing 11 passes", () => {
    for (const text of [
      "Signed in Dec 11, 2026, 11:18 AM",
      "Edge on Windows (this browser) Signed in Dec 15, 2026, 11:18 AM · last active Dec 15, 2026, 11:18 AMSign out",
      "Signed in Nov 11, 2026, 11:11\u202fPM · last active Nov 11, 2026, 11:59 PM",
      "Signed in as dashboard@example.com."
    ]) assert.doesNotMatch(withoutSessionTimes(text), INVENTED, text);
  });
});

describe("dashboard in a real browser", { skip, timeout: 300_000 }, () => {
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

  const cookies = async () => (await b.send("Network.getCookies", { urls: [base] })).cookies;
  const text = id => b.evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ""`);
  let loads = 0;
  // A fresh document each time (a change of #hash alone would not reload the page).
  async function open(hash = "", width = 1280) {
    await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    loads += 1;
    await b.navigate(`${base}/dashboard?load=${loads}${hash}`);
    await b.waitFor(`document.getElementById("overviewEmail")?.textContent === ${JSON.stringify(EMAIL)}`, 15_000);
    // Teams are loaded when Overview or Teams is shown (as before the redesign).
    if (["", "#overview", "#teams"].includes(hash)) await b.waitFor(`/^\\d+$/.test(document.getElementById("teamCount").textContent)`, 10_000);
  }
  const visibleSections = () => b.evaluate(`[...document.querySelectorAll(".qc-dash-section")].filter(s => s.getClientRects().length).map(s => s.id)`);
  const key = async (name, code, vk) => {
    for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode: vk });
    await sleep(60);
  };

  it("signed out, /dashboard sends the visitor to /login", async () => {
    await b.navigate(`${base}/dashboard`);
    await b.waitFor("location.pathname === '/login'", 10_000);
  });

  it("after registering, the overview shows the account exactly as /api/me reports it", async () => {
    await b.navigate(`${base}/register`);
    await b.evaluate(`(() => { email.value = ${JSON.stringify(EMAIL)}; password.value = "correct horse battery"; registerForm.requestSubmit(); return true; })()`);
    await b.waitFor("location.pathname === '/dashboard'", 15_000);
    await open();
    const me = await b.evaluate(`fetch("/api/me", { credentials: "same-origin" }).then(r => r.json())`);
    const shown = await b.evaluate(`({
      pill: userEmail2.textContent, name: overviewName.textContent, email: overviewEmail.textContent,
      verified: overviewVerified.textContent, twoFactor: overviewTwoFactor.textContent, google: overviewGoogle.textContent,
      teams: teamCount.textContent, since: overviewSince.textContent, welcome: welcomeTitle.textContent, signedIn: welcomeText.textContent
    })`);
    assert.equal(shown.pill, me.email);
    assert.equal(shown.email, me.email);
    assert.equal(shown.name, me.name || "Not set");
    assert.equal(shown.verified, me.emailVerified ? "Verified" : "Not verified");
    assert.equal(shown.twoFactor, me.twoFactorEnabled ? "On" : "Off");
    assert.equal(shown.google, me.googleLinked ? "Connected" : "Not connected");
    assert.equal(shown.teams, "0");
    assert.equal(shown.since, me.createdAt ? new Date(me.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" }) : "Not available");
    assert.equal(shown.welcome, me.name ? `Welcome back, ${me.name}` : "Welcome back");
    assert.equal(shown.signedIn, `Signed in as ${me.email}.`);
  });

  it("shows no invented figures, and Activity and Plans say plainly they are not available", async () => {
    const s = await b.evaluate(`({
      page: document.querySelector("main").textContent.replace(/\\s+/g, " "),
      metrics: document.querySelectorAll(".qc-metric-grid").length,
      activity: { text: activitySection.textContent.replace(/\\s+/g, " "), controls: activitySection.querySelectorAll("button, input, select, textarea, form").length },
      plans: { text: plansSection.textContent.replace(/\\s+/g, " "), controls: plansSection.querySelectorAll("button, input, select, textarea, form, a").length }
    })`);
    assert.equal(s.metrics, 0);
    assert.doesNotMatch(withoutSessionTimes(s.page), INVENTED);
    assert.match(s.activity.text, /Not available/);
    assert.match(s.activity.text, /does not save a history of the files you convert/);
    assert.equal(s.activity.controls, 0, "Activity has nothing that looks usable");
    assert.match(s.plans.text, /Paid plans not available/);
    assert.match(s.plans.text, /no paid plans, upgrades or billing/);
    assert.equal(s.plans.controls, 0, "Plans has no upgrade or payment control");
  });

  it("forms that do not apply stay hidden (email code form, Turn off 2FA while 2FA is off)", async () => {
    await open("#security");
    const s = await b.evaluate(`[ "emailVerifyForm", "twoFactorDisableForm", "twoFactorSetup" ].map(id => ({ id, hidden: document.getElementById(id).hidden, shown: document.getElementById(id).getClientRects().length > 0 }))`);
    assert.deepEqual(s, [
      { id: "emailVerifyForm", hidden: true, shown: false },
      { id: "twoFactorDisableForm", hidden: true, shown: false },
      { id: "twoFactorSetup", hidden: true, shown: false }
    ]);
    assert.equal(await b.evaluate(`twoFactorStartBtn.getClientRects().length > 0`), true, "Set up 2FA is offered instead");
  });

  it("each sidebar link shows exactly one section, updates the title, aria-current and address, and moves focus", async () => {
    await open();
    for (const [i, section] of SECTIONS.entries()) {
      await b.evaluate(`document.querySelector('.qc-sidebar a[data-section="${section}"]').click(), true`);
      await sleep(80);
      assert.deepEqual(await visibleSections(), [`${section}Section`]);
      const s = await b.evaluate(`({ title: dashTitle.textContent, doc: document.title, hash: location.hash, focused: document.activeElement.id,
        current: [...document.querySelectorAll(".qc-sidebar [aria-current=page]")].map(a => a.dataset.section) })`);
      assert.deepEqual(s, { title: TITLES[i], doc: `${TITLES[i]} | Dashboard | QuickConvert`, hash: `#${section}`, focused: "dashTitle", current: [section] });
    }
  });

  it("in-page links and deep links open the right section", async () => {
    await open();
    for (const [goto, label] of [["profile", "Edit profile"], ["security", "Security settings"], ["teams", "Manage teams"]]) {
      await b.evaluate(`document.querySelector('a[data-section="overview"]').click(), true`);
      await b.evaluate(`[...document.querySelectorAll(".qdb-card-links a")].find(a => a.textContent === ${JSON.stringify(label)}).click(), true`);
      await sleep(80);
      assert.deepEqual(await visibleSections(), [`${goto}Section`], label);
    }
    await b.evaluate(`document.querySelector('a[data-section="activity"]').click(), document.querySelector("#activitySection a[data-goto]").click(), true`);
    await sleep(80);
    assert.deepEqual(await visibleSections(), ["securitySection"], "Activity links to signed-in devices");
    for (const section of ["plans", "settings", "nonsense"]) {
      await open(`#${section}`);
      assert.deepEqual(await visibleSections(), [section === "nonsense" ? "overviewSection" : `${section}Section`]);
    }
  });

  it("all ten tool links, Home, the brand and All tools lead to pages that exist", async () => {
    await open();
    const links = await b.evaluate(`({
      tools: [...document.querySelectorAll(".qdb-tools-card .qc-quick-tool-grid a")].map(a => a.getAttribute("href")),
      other: [...document.querySelectorAll(".qc-dashboard-brand, .qdb-sidebar-tools, .qc-dashboard-actions a, .qdb-welcome a")].map(a => a.getAttribute("href"))
    })`);
    assert.deepEqual([...links.tools].sort(), [...TOOLS].sort());
    assert.deepEqual(links.other, ["/", "/#tools", "/", "/#tools"]);
    for (const href of [...links.tools, "/"]) {
      const res = await fetch(base + href);
      assert.equal(res.status, 200, href);
    }
    assert.match(await (await fetch(base + "/")).text(), /id="tools"/, "the homepage has the #tools anchor");
  });

  it("saving the profile and creating a team update the overview", async () => {
    await open("#profile");
    await b.evaluate(`(() => { userName.value = "Rohan"; updateProfileBtn.click(); return true; })()`);
    await b.waitFor(`updateMsg.textContent === "Profile updated."`, 10_000);
    assert.deepEqual(await b.evaluate(`({ name: overviewName.textContent, welcome: welcomeTitle.textContent })`), { name: "Rohan", welcome: "Welcome back, Rohan" });
    await b.evaluate(`document.querySelector('a[data-section="teams"]').click(), true`);
    await b.evaluate(`(() => { teamName.value = "Studio"; createTeamBtn.click(); return true; })()`);
    await b.waitFor(`teamMsg.textContent === "Team created."`, 10_000);
    await b.waitFor(`teamCount.textContent === "1"`, 10_000);
    assert.equal(await b.evaluate(`document.querySelectorAll("#teamsList .qc-team-card").length`), 1);
  });

  it("keyboard: skip link first, then the sidebar in order, with visible focus", async () => {
    await open();
    await b.evaluate(`document.activeElement?.blur(); true`);
    const stops = [];
    for (let i = 0; i < 10; i += 1) {
      await key("Tab", "Tab", 9);
      stops.push(await b.evaluate(`(() => { const el = document.activeElement; const st = getComputedStyle(el);
        return { name: el.dataset.section || el.id || el.className.split(" ")[0], visible: st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0 }; })()`));
    }
    assert.deepEqual(stops.map(s => s.name), ["qdb-skip", "qc-dashboard-brand", ...SECTIONS, "qdb-sidebar-tools"]);
    assert.deepEqual(stops.filter(s => !s.visible), [], "every stop shows a focus outline");
    await b.evaluate(`document.querySelector(".qdb-skip").focus(), true`);
    await key("Enter", "Enter", 13);
    assert.equal(await b.evaluate("document.activeElement.id"), "dashTitle", "the skip link moves focus to the content");
  });

  for (const width of WIDTHS) {
    it(`at ${width}px every section fits the window with usable targets`, async () => {
      await open("", width);
      const problems = [];
      for (const section of SECTIONS) {
        await b.evaluate(`document.querySelector('a[data-section="${section}"]').click(), true`);
        await sleep(120);
        const s = await b.evaluate(`(() => {
          const nav = document.querySelector(".qc-sidebar nav").getBoundingClientRect();
          const active = document.querySelector(".qc-sidebar a.active").getBoundingClientRect();
          const inStrip = el => el.closest(".qc-sidebar nav");
          const shown = el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
          return {
            scrollWidth: document.documentElement.scrollWidth,
            outside: [...document.querySelectorAll("body *")].filter(el => shown(el) && !inStrip(el) && !el.closest(".qdb-visually-hidden, .qdb-skip"))
              .filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < -0.5 || r.right > innerWidth + 0.5); })
              .map(el => el.id || el.className || el.tagName).slice(0, 5),
            small: [...document.querySelectorAll("a, button, input")].filter(el => shown(el) && !el.closest(".qdb-visually-hidden, .qdb-skip"))
              .map(el => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.height < 44 - 0.5)
              .map(({ el, r }) => (el.id || el.textContent.trim() || el.className) + " " + Math.round(r.height)).slice(0, 5),
            activeInStrip: active.left >= nav.left - 0.5 && active.right <= nav.right + 0.5,
            sidebarBeside: document.querySelector(".qc-sidebar").getBoundingClientRect().right <= document.querySelector(".qc-dashboard-main").getBoundingClientRect().left + 0.5
          };
        })()`);
        const where = `${section} @${width}`;
        if (s.scrollWidth > width) problems.push(`${where}: scrollWidth ${s.scrollWidth}`);
        if (s.outside.length) problems.push(`${where}: outside the window ${s.outside.join(", ")}`);
        if (s.small.length) problems.push(`${where}: targets under 44px ${s.small.join(", ")}`);
        if (!s.activeInStrip) problems.push(`${where}: the current section's link is scrolled out of view`);
        if ((width >= 960) !== s.sidebarBeside) problems.push(`${where}: sidebar should be ${width >= 960 ? "beside" : "above"} the content`);
        const visible = await visibleSections();
        if (visible.length !== 1 || visible[0] !== `${section}Section`) problems.push(`${where}: visible ${visible.join(",")}`);
      }
      assert.deepEqual(problems, []);
    });
  }

  it("Sign out ends the session; the dashboard then sends the visitor to /login", async () => {
    await open();
    const sid = (await cookies()).find(c => c.name === "qc_sid")?.value;
    assert.ok(sid, "signed in before");
    await b.evaluate(`logoutBtn.click(), true`);
    await b.waitFor("location.pathname === '/'", 10_000);
    assert.ok(!(await cookies()).some(c => c.name === "qc_sid"), "cookie removed");
    assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: `qc_sid=${sid}` } })).status, 401, "the old session no longer works");
    await b.navigate(`${base}/dashboard`);
    await b.waitFor("location.pathname === '/login'", 10_000);
  });

  it("no page errors, console errors, CSP violations or responses from outside the machine", () => {
    assert.deepEqual(b.problems(), []);
    const consoleErrors = b.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
    assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
    const external = b.events.filter(e => e.method === "Network.responseReceived" && !isLocal(e.params.response.url));
    assert.deepEqual(external.map(e => e.params.response.url), []);
  });
});
