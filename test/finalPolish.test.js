// Phase 3 Stage 12: final CSS cleanup, accessibility and performance fixes, on the isolated
// test server (in-memory database, temporary uploads folder). Covers:
// - the page-level <style> blocks that fought style.css are gone (their live rules moved into it);
// - no legacy red hover/focus rules remain for upload areas and sign-in fields;
// - the logo and founder photo are served as small copies, at their displayed proportions;
// - Compress Image's quality slider has a label; About's headings do not skip a level and its
//   browser sentence distinguishes browser-side and server-side tools;
// - contrast of the sign-in panel's eyebrow text, 44px password toggle, breadcrumb links and
//   dashboard skip link;
// - site-wide reduced motion; no horizontal overflow at 320px and 1920px on every page.
// Browser parts are skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(helpers.ROOT, "public");
const CSS = fs.readFileSync(path.join(PUBLIC, "css", "style.css"), "utf8");
const TOOLS = ["/compress-pdf", "/compress-image", "/merge-pdf", "/split-pdf", "/image-to-pdf", "/pdf-to-jpg", "/pdf-to-png", "/pdf-to-word", "/word-to-pdf", "/image-resizer", "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark", "/jpg-to-pdf", "/compress-pdf-to-100kb", "/compress-pdf-to-200kb"]; // last 3: Stage 5.6
const BLOG = fs.readdirSync(path.join(PUBLIC, "blog")).map(f => (f === "index.html" ? "/blog/" : "/blog/" + f)); // the index is served at /blog/ (Stage 5.4a-2)
const PAGES = ["/", ...TOOLS, "/login", "/register", "/about", "/contact", "/join-team", "/privacy", "/terms", "/disclaimer", "/no/such/page", ...BLOG, "/pdf-tools-guide.html"];

// WCAG relative luminance contrast of two rgb() strings.
const contrast = (a, b) => {
  const lum = s => { const [r, g, b2] = s.match(/[\d.]+/g).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b2; };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

describe("Stage 12: cleanup, accessibility and performance", { timeout: 600_000 }, () => {
  let base;
  let close;
  let fakeDb;

  before(async () => {
    fakeDb = helpers.installFakeDb();
    ({ base, close } = await helpers.startServer());
  });

  after(async () => {
    await close?.();
    fakeDb?.restore();
  });

  it("no page keeps its own <style> block; the legacy red upload/field focus rules are gone", async () => {
    for (const page of PAGES) {
      const html = await (await fetch(base + page)).text();
      assert.doesNotMatch(html, /<style\b/, `${page}: no inline <style>`);
    }
    assert.doesNotMatch(CSS, /\.upload-area:hover,|\.qc-field:focus-within label \{|#e53935 !important/, "legacy red focus/hover rules removed");
    // The live parts of the removed inline blocks now live in style.css, scoped to their pages.
    assert.match(CSS, /body\.qip-contact \.btn-loading \{[^}]*pointer-events: none;[^}]*opacity: 0\.7;/);
    assert.match(CSS, /body\.qip-legal \.legal-wrapper \{\s*display: flex;\s*justify-content: center;/);
  });

  it("the logo and founder photo are small copies with the original proportions", async () => {
    const logo = await fetch(base + "/images/logo-160.png");
    assert.equal(logo.status, 200);
    const logoBytes = Buffer.from(await logo.arrayBuffer());
    assert.ok(logoBytes.length < 20_000, `logo is ${logoBytes.length} bytes`);
    const sharp = require("sharp");
    const [small, original] = await Promise.all([sharp(logoBytes).metadata(), sharp(path.join(PUBLIC, "logo.png")).metadata()]);
    assert.ok(Math.abs(small.width / small.height - original.width / original.height) < 0.005, "same aspect ratio as logo.png");
    const photo = await fetch(base + "/images/founder-240.jpg");
    assert.equal(photo.status, 200);
    const meta = await sharp(Buffer.from(await photo.arrayBuffer())).metadata();
    assert.deepEqual([meta.width, meta.height], [240, 240], "2× the 120px display size");
    for (const page of PAGES) {
      const html = await (await fetch(base + page)).text();
      assert.doesNotMatch(html, /<img src="\/logo\.png"/, `${page}: uses the small logo`);
    }
    // logo.png itself stays (sharing previews and other references may use it).
    assert.equal((await fetch(base + "/logo.png")).status, 200);
  });

  it("About: the browser sentence names which tools run in the browser and which use the server", async () => {
    const html = (await (await fetch(base + "/about")).text()).replace(/\s+/g, " ");
    assert.doesNotMatch(html, /designed to work directly in your browser/);
    // The exact lists are checked against the tools' scripts in test/processingClaims.test.js.
    assert.match(html, /Some tools process files right in your browser; the others upload your files to our server for processing\./);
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
      await sleep(200);
    }

    it("Compress Image: the quality slider has its own label", async () => {
      await open("/compress-image");
      const label = await b.evaluate(`(() => { const q = document.getElementById("quality"); return q.labels.length === 1 ? q.labels[0].textContent.replace(/\\s+/g, " ").trim() : null; })()`);
      assert.equal(label, "Quality: 70 Lower = smaller file");
    });

    it("About: headings do not skip a level; the founder photo has its size before it loads", async () => {
      await open("/about");
      const s = await b.evaluate(`({ levels: [...document.querySelectorAll("main h1, main h2, main h3, main h4, main h5, main h6")].map(h => +h.tagName[1]),
        img: (i => [i.getAttribute("width"), i.getAttribute("height"), i.getAttribute("src")])(document.querySelector(".founder-image img")) })`);
      for (let i = 1; i < s.levels.length; i += 1) assert.ok(s.levels[i] <= s.levels[i - 1] + 1, `h${s.levels[i - 1]} → h${s.levels[i]}`);
      assert.deepEqual(s.img, ["120", "120", "/images/founder-240.jpg"]);
    });

    it("sign-in panel eyebrow text has at least 4.5:1 contrast on its background", async () => {
      for (const page of ["/login", "/register"]) {
        await open(page);
        const c = await b.evaluate(`(() => { const p = document.querySelector(".qc-auth-aside .qc-eyebrow"); let bg = "rgba(0, 0, 0, 0)";
          for (let e = p; e && /rgba\\(0, 0, 0, 0\\)|transparent/.test(bg); e = e.parentElement) bg = getComputedStyle(e).backgroundColor; return [getComputedStyle(p).color, bg]; })()`);
        assert.ok(contrast(c[0], c[1]) >= 4.5, `${page}: ${c[0]} on ${c[1]} = ${contrast(c[0], c[1]).toFixed(2)}`);
      }
    });

    it("small controls are at least 44×44: password toggle, breadcrumb links, dashboard skip link", async () => {
      for (const page of ["/login", "/register"]) {
        await open(page, 375);
        const r = await b.evaluate(`(() => { const t = document.getElementById("togglePassBtn"), f = t.closest(".qc-input-wrap").querySelector("input");
          const a = t.getBoundingClientRect(), i = f.getBoundingClientRect(); return { w: a.width, h: a.height, inside: a.top >= i.top && a.bottom <= i.bottom && a.right <= i.right }; })()`);
        assert.deepEqual(r, { w: 44, h: 44, inside: true }, page);
      }
      for (const page of BLOG.slice(0, 2).concat("/pdf-tools-guide.html")) {
        await open(page, 375);
        const sizes = await b.evaluate(`[...document.querySelectorAll(".qip-crumbs a")].map(a => { const r = a.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })`);
        for (const [w, h] of sizes) assert.ok(w >= 44 && h >= 44, `${page}: crumb ${w}×${h}`);
      }
      // The skip link only appears when focused; it needs a signed-in dashboard.
      await open("/register");
      await b.evaluate(`(() => { email.value = "polish@example.com"; password.value = "correct horse battery"; registerForm.requestSubmit(); return true; })()`);
      await b.waitFor("location.pathname === '/dashboard'", 15_000);
      await sleep(300);
      for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const skipLink = await b.evaluate(`(() => { const a = document.activeElement; const r = a.getBoundingClientRect(); return { cls: a.className, h: Math.round(r.height), visible: r.top >= 0 }; })()`);
      assert.deepEqual(skipLink, { cls: "qdb-skip", h: 44, visible: true });
    });

    it("reduced motion applies site-wide, not only in components with their own rule", async () => {
      await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      try {
        for (const page of ["/", "/compress-pdf", "/login", "/dashboard", "/about"]) {
          await open(page, 375);
          await b.evaluate(`document.getElementById("mobileMenuBtn")?.click(), true`);
          const moving = await b.evaluate(`(() => { const ms = v => Math.max(...v.split(",").map(x => parseFloat(x) * (x.trim().endsWith("ms") ? 1 : 1000))); const out = [];
            for (const el of document.querySelectorAll("*")) for (const p of [null, "::before", "::after"]) { const st = getComputedStyle(el, p);
              if (ms(st.transitionDuration) > 0 || (st.animationName !== "none" && ms(st.animationDuration) > 0)) out.push((el.id || el.className || el.tagName).toString().slice(0, 30) + (p || "")); }
            return out.slice(0, 5); })()`);
          assert.deepEqual(moving, [], `${page}: still animating`);
        }
      } finally {
        await b.send("Emulation.setEmulatedMedia", { features: [] });
      }
    });

    for (const width of [320, 1920]) {
      it(`at ${width}px no page is wider than the window`, async () => {
        const wide = [];
        for (const page of PAGES) {
          await open(page, width);
          const sw = await b.evaluate("document.documentElement.scrollWidth");
          if (sw > width) wide.push(`${page}: ${sw}`);
        }
        assert.deepEqual(wide, []);
      });
    }

    it("no page errors, console errors, CSP violations or responses from outside the machine", () => {
      assert.deepEqual(b.problems(), []);
      const consoleErrors = b.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
      assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
      const external = b.events.filter(e => e.method === "Network.responseReceived" && !isLocal(e.params.response.url));
      assert.deepEqual(external.map(e => e.params.response.url), []);
    });
  });
});
