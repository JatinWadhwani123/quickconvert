// Phase 3 Stage 11: information, legal, contact, join-team, 404, blog and guide pages,
// against the isolated test server (in-memory test database; no mail is configured,
// so the contact API answers "not configured" and nothing is sent anywhere).
// Covers: status codes and robots rules; the shared header and footer copied exactly
// from the homepage; header/session scripts; canonical URLs and descriptions kept; the
// page content kept (title, heading and list counts recorded before the redesign);
// every internal link and image answers; breadcrumbs; the contact form (labels,
// required fields, its real request, the message toast); join-team without a session;
// the 404 page on deep paths; layout at five widths; keyboard focus; reduced motion;
// no page errors, CSP violations or outside responses. Browser parts are skipped when
// no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const WIDTHS = [375, 768, 1024, 1280, 1440];
const SITE = "https://quickconvert.online";

// Recorded from the pages before the redesign. The guide's list gained two links to
// existing articles in its "Related Guides" list (11 → 13).
const CONTENT = {
  "/about": { h1: "About QuickConvert", h2: 6, h3: 1, li: 5 }, // Stage 6.3: rewritten. Stage 12: the founder role is an <h3> (was an <h4> skipping a level)
  "/privacy": { h1: "Privacy Policy", h2: 16, h3: 0, li: 24 }, // Stage 5.4a: rewritten (Google ad/Analytics disclosures, cookies, services, rights)
  "/terms": { h1: "Terms & Conditions", h2: 13, h3: 0, li: 8 },
  "/disclaimer": { h1: "Disclaimer", h2: 9, h3: 0, li: 0 },
  "/contact": { h1: "Contact", h2: 4, h3: 0, li: 11 }, // Stage 6.3: help sections added
  "/pdf-tools-guide.html": { h1: "Which tool do I need?", h2: 5, h3: 5, li: 19 }, // Stage 6.3: comparison table. Stage 6.7 and 6.8: three new articles each in Related Guides
  "/blog/best-image-size-for-website-seo.html": { h1: "Best Image Size for Website SEO (Complete Guide)", h2: 8, h3: 9, li: 13 }, // Stage 6.6: rewritten (sources, site examples)
  "/blog/compress-pdf-without-losing-quality.html": { h1: "How to Compress PDF Without Losing Quality", h2: 8, h3: 0, li: 21 }, // Stage 5.4a-2: rewritten (accurate, expanded). Stage 6.7: worked example
  "/blog/convert-word-to-pdf-without-losing-formatting.html": { h1: "How to Convert Word to PDF Without Losing Formatting", h2: 7, h3: 11, li: 19 }, // Stage 6.6: what the converter leaves out
  "/blog/how-to-compress-pdf-for-email.html": { h1: "How to Compress a PDF for Email and Gmail", h2: 11, h3: 8, li: 21 }, // Stage 6.7: worked example
  "/blog/how-to-merge-pdf-files-online.html": { h1: "How to Merge PDF Files Online (Simple Step-by-Step Guide)", h2: 8, h3: 8, li: 17 }, // Stage 5.4a-2: expanded. Stage 6.6: signature line
  "/blog/check-if-a-pdf-tool-uploads-your-file.html": { h1: "Does a PDF Tool Upload Your File? How to Check in Your Browser", h2: 6, h3: 2, li: 22 }, // Stage 6.7: new
  "/blog/why-a-pdf-opens-sideways.html": { h1: "Why a PDF Opens Sideways, and How to Fix It for Good", h2: 6, h3: 10, li: 16 }, // Stage 6.7: new
  "/blog/a4-vs-us-letter-pdf-page-sizes.html": { h1: "A4 or US Letter? What Happens When PDF Page Sizes Are Mixed", h2: 7, h3: 4, li: 19 }, // Stage 6.7: new
  "/blog/what-survives-pdf-to-word-conversion.html": { h1: "What Survives a PDF to Word Conversion, and What You'll Need to Fix", h2: 10, h3: 0, li: 37 }, // Stage 6.8: new
  "/blog/does-splitting-a-pdf-make-it-smaller.html": { h1: "Does Splitting a PDF Make It Smaller? Why the Parts Don't Add Up", h2: 8, h3: 6, li: 18 }, // Stage 6.8: new
  "/blog/pdf-to-image-dpi-100-144-or-300.html": { h1: "100, 144 or 300 DPI? Choosing a Setting for PDF to JPG and PNG", h2: 10, h3: 3, li: 21 }, // Stage 6.8: new
  "/blog/": { h1: "QuickConvert Blog", h2: 11, h3: 0, li: 0 } // Stage 5.4a-2: blog index (public/blog/index.html)
};
const PAGES = Object.keys(CONTENT);
const ARTICLES = PAGES.filter(p => (p.startsWith("/blog/") && p !== "/blog/") || p === "/pdf-tools-guide.html");
const NOT_FOUND = "/no/such/page/here";
const ALL = [...PAGES, NOT_FOUND];

const block = (html, re) => html.replace(/\r\n/g, "\n").match(re)?.[0];
const HEADER = /<header class="qch"[\s\S]*?<\/header>/;
const FOOTER = /<footer class="qcf">[\s\S]*?<\/footer>/;

describe("information, legal, contact, 404 and article pages", { timeout: 600_000 }, () => {
  let base;
  let close;
  let fakeDb;
  const html = {};

  before(async () => {
    fakeDb = helpers.installFakeDb();
    ({ base, close } = await helpers.startServer());
    for (const page of [...ALL, "/", "/join-team"]) html[page] = await (await fetch(base + page)).text();
  });

  after(async () => {
    await close?.();
    fakeDb?.restore();
  });

  it("each page answers with the right status and robots rules", async () => {
    for (const page of PAGES) {
      const res = await fetch(base + page);
      assert.equal(res.status, 200, page);
      assert.match(res.headers.get("content-type"), /text\/html/, page);
      assert.doesNotMatch(html[page], /<meta name="robots" content="noindex/, `${page} stays indexable`);
    }
    const missing = await fetch(base + NOT_FOUND);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("x-robots-tag"), /noindex/);
    assert.match(html[NOT_FOUND], /<meta name="robots" content="noindex">/);
    const join = await fetch(base + "/join-team");
    assert.equal(join.status, 200);
    assert.match(join.headers.get("x-robots-tag"), /noindex/);
  });

  it("every page uses the homepage's header and footer exactly, with the header scripts in order", () => {
    const header = block(html["/"], HEADER);
    const footer = block(html["/"], FOOTER);
    for (const page of ALL) {
      const h = html[page];
      assert.equal(block(h, HEADER), header, `${page}: header`);
      assert.equal(block(h, FOOTER), footer, `${page}: footer`);
      assert.equal(h.match(/<header\b/g).length, 1, `${page}: one <header>`);
      assert.equal(h.match(/<footer\b/g).length, 1, `${page}: one <footer>`);
      assert.equal(h.match(/<main\b/g)?.length, 1, `${page}: one <main>`);
      assert.doesNotMatch(h, /class="navbar"|class="footer"/, `${page}: old header/footer gone`);
      // Current versions: session.js and site.js were bumped by Security-1, header.js by Stage 6.2.
      const order = [["session", 2], ["header", 4], ["site", 2]].map(([n, v]) => h.indexOf(`<script src="/js/core/${n}.js?v=${v}"></script>`));
      assert.ok(order.every(i => i > 0) && order[0] < order[1] && order[1] < order[2], `${page}: session.js, header.js, site.js once, in order`);
      assert.match(h, /<link rel="stylesheet" href="\/css\/style\.css\?v=6">/, `${page}: absolute stylesheet link`);
    }
  });

  it("canonical URLs, titles and descriptions are kept; articles have no leftover inline styles", () => {
    for (const page of PAGES) {
      const h = html[page];
      assert.equal(h.match(/<link rel="canonical" href="([^"]+)"/)?.[1], SITE + page, `${page}: canonical`);
      assert.match(h, /<meta name="description" content="[^"]{40,}">/, `${page}: description`);
      assert.match(h, /<title>[^<]{5,}<\/title>/, `${page}: title`);
    }
    // The shared header keeps its own style="display:none" (signed-in buttons, toggled by site.js).
    const own = page => html[page].replace(/\r\n/g, "\n").replace(HEADER, "");
    for (const page of ARTICLES) assert.doesNotMatch(own(page), /<style|style="/, `${page}: no inline styles`);
    assert.doesNotMatch(own("/contact"), /style="/, "contact: no inline styles");
  });

  it("every internal link and image on these pages answers", async () => {
    const targets = new Set();
    for (const page of [...ALL, "/join-team"]) {
      for (const [, url] of html[page].matchAll(/(?:href|src)="(\/[^"#]*)/g)) targets.add(url);
      for (const [, url] of html[page].matchAll(/src="\.\.(\/[^"]+)"/g)) targets.add(url);
    }
    const bad = [];
    for (const url of targets) {
      const res = await fetch(base + url, { redirect: "manual" });
      if (res.status !== 200) bad.push(`${url} → ${res.status}`);
    }
    assert.deepEqual(bad, []);
    // Stage 12: the About page shows a 240×240 copy of the founder photo (displayed at 120px).
    assert.ok(targets.has("/images/founder-240.jpg") || [...targets].some(t => t.endsWith("/images/founder-240.jpg")), "the founder photo is checked");
  });

  describe("in a browser", { skip }, () => {
    let b;

    before(async () => {
      b = await launchBrowser();
    });

    after(async () => {
      await b?.close();
    });

    async function open(page, width = 1280) {
      await b.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await b.navigate(base + page);
      await sleep(150);
    }
    const posts = path => b.events.filter(e => e.method === "Network.requestWillBeSent" && e.params.request.method === "POST" && new URL(e.params.request.url).pathname === path);

    it("the page content is kept: title and the number of headings and list items", async () => {
      for (const page of PAGES) {
        await open(page);
        const c = await b.evaluate(`(() => { const main = document.querySelector("main"); const body = main.cloneNode(true); body.querySelector(".qip-crumbs")?.remove();
          return { h1s: document.querySelectorAll("h1").length, h1: main.querySelector("h1").textContent.replace(/\\s+/g, " ").trim(),
            h2: body.querySelectorAll("h2").length, h3: body.querySelectorAll("h3").length, li: body.querySelectorAll("li").length }; })()`);
        const want = CONTENT[page];
        assert.deepEqual(c, { h1s: 1, ...want }, page);
      }
    });

    it("articles: breadcrumb back to the guide, an <article>, and the current article marked in its lists", async () => {
      for (const page of ARTICLES) {
        await open(page);
        const s = await b.evaluate(`(() => {
          const crumbs = [...document.querySelectorAll(".qip-crumbs li")];
          return { label: document.querySelector(".qip-crumbs").getAttribute("aria-label"), links: crumbs.map(li => li.querySelector("a")?.getAttribute("href") || null),
            last: crumbs.at(-1).getAttribute("aria-current"), article: !!document.querySelector("main > article h1"),
            selfLinks: [...document.querySelectorAll("article a")].filter(a => a.getAttribute("href") === location.pathname).map(a => a.getAttribute("aria-current")) };
        })()`);
        assert.equal(s.label, "Breadcrumb");
        assert.deepEqual(s.links, page === "/pdf-tools-guide.html" ? ["/", null] : ["/", "/pdf-tools-guide.html", null], page);
        assert.equal(s.last, "page");
        assert.ok(s.article, `${page}: content is in an <article>`);
        assert.ok(s.selfLinks.every(v => v === "page"), `${page}: links to itself are marked as the current page`);
      }
    });

    it("contact: every control has a label; empty fields are blocked before anything is sent", async () => {
      await open("/contact");
      const labels = await b.evaluate(`[...document.querySelectorAll("#contactForm input, #contactForm select, #contactForm textarea")]
        .map(el => ({ name: el.name, required: el.required, label: el.labels.length === 1 ? el.labels[0].textContent.trim() : null }))`);
      assert.deepEqual(labels, [
        { name: "name", required: true, label: "Name" }, { name: "email", required: true, label: "Email" },
        { name: "subject", required: true, label: "Subject" }, { name: "message", required: true, label: "Message" }
      ]);
      const before = posts("/api/contact").length;
      await b.evaluate(`document.getElementById("sendBtn").click(), true`);
      await sleep(200);
      assert.equal(posts("/api/contact").length, before, "the browser's required-field check stops the request");
      assert.equal(await b.evaluate(`document.activeElement.name`), "name", "focus goes to the first empty field");
    });

    it("contact: a complete form sends its usual request; the reply is shown in a toast that then hides", async () => {
      await open("/contact");
      await b.evaluate(`(() => { const f = document.getElementById("contactForm");
        f.name.value = "Test Person"; f.email.value = "person@example.com"; f.subject.value = "Support"; f.message.value = "Hello from the layout test.";
        document.getElementById("sendBtn").click(); return true; })()`);
      await b.waitFor(`document.getElementById("toast").classList.contains("show")`, 10_000);
      const sent = posts("/api/contact").at(-1);
      assert.ok(sent, "POST /api/contact was sent");
      assert.deepEqual(JSON.parse(sent.params.request.postData), { name: "Test Person", email: "person@example.com", subject: "Support", message: "Hello from the layout test." });
      const toast = await b.evaluate(`(() => { const t = document.getElementById("toast"); const st = getComputedStyle(t); const r = t.getBoundingClientRect();
        return { text: t.textContent, role: t.getAttribute("role"), position: st.position, visible: st.visibility, inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
          button: document.getElementById("sendBtn").disabled, buttonText: document.getElementById("sendBtn").textContent }; })()`);
      // No mail service in tests: the server's own "not configured" answer is shown.
      assert.match(toast.text, /The contact form is not configured\./);
      assert.deepEqual({ ...toast, text: undefined }, { text: undefined, role: "status", position: "fixed", visible: "visible", inside: true, button: false, buttonText: "Send Message" });
      await b.waitFor(`!document.getElementById("toast").classList.contains("show")`, 6_000);
      await sleep(300);
      assert.equal(await b.evaluate(`getComputedStyle(document.getElementById("toast")).visibility`), "hidden", "the message hides again");
    });

    it("join team: without a token, and signed out with one, the page explains and offers sign-in — nothing is joined", async () => {
      await open("/join-team");
      await b.waitFor(`document.getElementById("status").textContent !== "Please wait…"`, 10_000);
      // Stage 7.4: without a token the page explains where invites come from; signed out: Log in and Home.
      assert.equal(await b.evaluate(`document.getElementById("status").textContent`), "Team invites come as a link from a team owner. Open the full link you were sent, or ask the owner for a new one.");
      assert.deepEqual(await b.evaluate(`[...document.querySelectorAll("#actions a")].map(a => [a.getAttribute("href"), a.textContent])`), [["/login", "Log in"], ["/", "Home"]]);
      const before = posts("/api/team/join").length;
      await open("/join-team?token=" + "a".repeat(64));
      await b.waitFor(`document.getElementById("status").textContent.startsWith("Log in (or create an account)")`, 10_000);
      const s = await b.evaluate(`({ links: [...document.querySelectorAll("#actions a")].map(a => [a.getAttribute("href"), a.textContent]),
        brand: document.querySelector(".qc-auth-brand").getAttribute("href"), title: document.querySelector("h1").textContent,
        card: (r => r.left >= 0 && r.right <= innerWidth)(document.querySelector(".qc-auth-card").getBoundingClientRect()) })`);
      assert.deepEqual(s, { links: [["/login", "Log in"], ["/register", "Create account"]], brand: "/", title: "Join team", card: true });
      assert.equal(posts("/api/team/join").length, before, "no join request without a session");
    });

    it("404: deep paths get the branded page, styled, with working way-finding", async () => {
      await open(NOT_FOUND);
      const s = await b.evaluate(`({ h1: document.querySelector("h1").textContent, bg: getComputedStyle(document.body).backgroundColor,
        links: [...document.querySelectorAll(".qip-404-links a")].map(a => a.getAttribute("href")), search: !!document.getElementById("siteSearch") })`);
      assert.equal(s.h1, "Page not found");
      assert.equal(s.bg, "rgb(247, 245, 240)", "the stylesheet loaded from a deep path");
      assert.deepEqual(s.links, ["/", "/compress-pdf", "/merge-pdf", "/image-to-pdf", "/pdf-to-word", "/pdf-tools-guide.html", "/contact"]);
      assert.ok(s.search, "the header's tool search is available");
      await b.evaluate(`document.querySelector('.qip-404-links a[href="/merge-pdf"]').click(), true`);
      await b.waitFor("location.pathname === '/merge-pdf'", 10_000);
    });

    for (const width of WIDTHS) {
      it(`at ${width}px every page fits the window`, async () => {
        const problems = [];
        for (const page of [...ALL, "/join-team"]) {
          await open(page, width);
          await b.evaluate(`document.querySelectorAll(".reveal-left,.reveal-right").forEach(e => e.classList.add("reveal-active")), true`);
          const s = await b.evaluate(`(() => {
            const shown = el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
            return { scrollWidth: document.documentElement.scrollWidth,
              outside: [...document.querySelectorAll("main *, footer *")].filter(shown).filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < -0.5 || r.right > innerWidth + 0.5); })
                .map(el => el.id || el.className || el.tagName).slice(0, 4),
              small: [...document.querySelectorAll("main button, main input, main select, main textarea, main .qip-crumbs a, main .qip-404-links a, main .cta-box a, main .qc-auth-submit")].filter(shown)
                .filter(el => el.getBoundingClientRect().height < 43.5).map(el => el.id || el.textContent.trim().slice(0, 20)).slice(0, 4) };
          })()`);
          if (s.scrollWidth > width) problems.push(`${page} @${width}: scrollWidth ${s.scrollWidth}`);
          if (s.outside.length) problems.push(`${page} @${width}: outside ${s.outside.join(", ")}`);
          if (s.small.length) problems.push(`${page} @${width}: small targets ${s.small.join(", ")}`);
        }
        assert.deepEqual(problems, []);
      });
    }

    it("keyboard: links and fields show a visible focus outline", async () => {
      const checks = [["/blog/how-to-merge-pdf-files-online.html", ".qip-crumbs a"], ["/blog/how-to-merge-pdf-files-online.html", ".cta-box a"],
        ["/contact", "#contactName"], ["/contact", "#sendBtn"], [NOT_FOUND, ".qip-404-links a"], ["/about", ".page-container a"]];
      for (const [page, selector] of checks) {
        await open(page);
        await b.evaluate(`document.activeElement?.blur(); true`);
        // Focus the element by Tab so :focus-visible applies as for keyboard users.
        await b.evaluate(`window.__target = document.querySelector(${JSON.stringify(selector)}), true`);
        let found = false;
        for (let i = 0; i < 80 && !found; i += 1) {
          for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
          found = await b.evaluate(`document.activeElement === window.__target`);
        }
        assert.ok(found, `${page} ${selector} is reachable by Tab`);
        const st = await b.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth), shadow: s.boxShadow }; })()`);
        assert.ok((st.style !== "none" && st.width > 0) || st.shadow !== "none", `${page} ${selector} shows focus: ${JSON.stringify(st)}`);
      }
    });

    it("reduced motion: the About page's founder card appears without animation", async () => {
      await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      try {
        await open("/about", 375);
        const s = await b.evaluate(`[...document.querySelectorAll(".reveal-left, .reveal-right")].map(el => { const st = getComputedStyle(el); return { opacity: st.opacity, transition: st.transitionDuration, transform: st.transform }; })`);
        assert.ok(s.length > 0);
        for (const v of s) assert.deepEqual(v, { opacity: "1", transition: "0s", transform: "none" });
      } finally {
        await b.send("Emulation.setEmulatedMedia", { features: [] });
      }
      await open("/about", 375);
      const moving = await b.evaluate(`[...document.querySelectorAll(".reveal-left, .reveal-right")].map(el => getComputedStyle(el).transform)`);
      assert.ok(moving.every(t => t === "none"), "no sideways slide even with motion allowed");
    });

    it("no page errors, console errors, CSP violations or responses from outside the machine", () => {
      assert.deepEqual(b.problems(), []);
      const consoleErrors = b.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
      assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
      const external = b.events.filter(e => e.method === "Network.responseReceived" && !isLocal(e.params.response.url));
      assert.deepEqual(external.map(e => e.params.response.url), []);
    });
  });
});
