// Stage 5.5 (performance), what must hold:
// - Caching: in production a versioned asset (?v=…) is cached for a year, immutable;
//   unversioned assets, HTML pages and no-store pages keep their old headers; outside
//   production nothing changes.
// - Icons: the 398 KB Lucide library is gone; /js/core/icons.js has every icon the
//   pages use and builds the same <svg> attributes Lucide did.
// - Analytics: analytics.js is deferred everywhere and nothing else calls gtag()/dataLayer.
// - pdf-lib: the four browser PDF tools no longer load it with the page; it is loaded on
//   the first intent (pointer down, focus, drag, hover) or when a file is chosen, once;
//   if it fails to load, the file stays selected and the next attempt works.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");
const env = require("../config/env");
const { PDFDocument } = require("pdf-lib");

const ROOT = path.join(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const read = (...p) => fs.readFileSync(path.join(PUBLIC, ...p), "utf8");
const PDF_TOOLS = [
  ["/rotate-pdf", "rotate-pdf.html", "rotatePdf"],
  ["/organize-pdf", "organize-pdf.html", "organizePdf"],
  ["/add-page-numbers", "add-page-numbers.html", "pageNumbers"],
  ["/add-watermark", "add-watermark.html", "watermark"]
];
const ICON_PAGES = ["index.html", "login.html", "register.html", "dashboard.html"];
const YEAR = "public, max-age=31536000, immutable";

function htmlFiles(dir = PUBLIC, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "vendor") htmlFiles(full, out); } else if (e.name.endsWith(".html")) out.push(full);
  }
  return out;
}

// icons.js run with a stand-in window: its icon table.
function iconTable() {
  const sandbox = { window: {}, document: {} };
  vm.runInNewContext(read("js", "core", "icons.js"), sandbox);
  return sandbox.window.lucide.icons;
}

describe("performance (Stage 5.5)", () => {
  describe("files", () => {
    it("the Lucide library is gone and nothing references it", () => {
      assert.equal(fs.existsSync(path.join(PUBLIC, "js", "lucide.min.js")), false);
      for (const file of htmlFiles()) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /lucide\.min\.js/, path.relative(PUBLIC, file));
      for (const page of ICON_PAGES) {
        assert.match(read("pages", page), /<script defer src="\/js\/core\/icons\.js\?v=1"><\/script>/, page);
      }
    });

    it("icons.js has every icon the pages and dashboard.js use, and nothing else", () => {
      const used = new Set();
      for (const text of [...ICON_PAGES.map(p => read("pages", p)), read("js", "pages", "dashboard.js")]) {
        for (const m of text.matchAll(/data-lucide(?:="|", ")([a-z0-9-]+)/g)) used.add(m[1]);
      }
      assert.ok(used.has("users"), "dashboard.js sets data-lucide=\"users\" at run time");
      assert.deepEqual(Object.keys(iconTable()).sort(), [...used].sort());
      assert.match(read("js", "core", "icons.js"), /lucide v0\.577\.0/);
      assert.match(read("js", "core", "icons.js"), /ISC License/);
    });

    it("analytics.js is deferred in <head> on every page that uses it, and is safe in any order", () => {
      let pages = 0;
      for (const file of htmlFiles()) {
        const html = fs.readFileSync(file, "utf8");
        if (!html.includes("/js/core/analytics.js")) continue;
        pages += 1;
        const head = html.slice(0, html.indexOf("</head>"));
        assert.match(head, /<script defer src="\/js\/core\/analytics\.js"><\/script>/, path.relative(PUBLIC, file));
        assert.doesNotMatch(html, /<script src="\/js\/core\/analytics\.js">/, path.relative(PUBLIC, file));
      }
      assert.ok(pages >= 28, `analytics.js on ${pages} pages`);
      const analytics = read("js", "core", "analytics.js");
      assert.match(analytics, /window\.dataLayer = window\.dataLayer \|\| \[\];/);
      assert.doesNotMatch(analytics.replace("window.dataLayer = window.dataLayer || [];", ""), /dataLayer\s*=\s*\[/);
    });

    it("nothing but analytics.js and consent.js calls gtag() or touches dataLayer", () => { // consent.js since Stage 5.4b-1
      const callers = [];
      const scan = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { if (e.name !== "vendor") scan(full); continue; }
          if (!/\.(html|js|mjs)$/.test(e.name) || full.endsWith(path.join("core", "analytics.js")) || full.endsWith(path.join("core", "consent.js"))) continue;
          const code = fs.readFileSync(full, "utf8").replace(/<!--[\s\S]*?-->/g, "").replace(/googletagmanager\.com\/gtag\/js/g, "");
          if (/\bgtag\b|dataLayer/.test(code)) callers.push(path.relative(PUBLIC, full));
        }
      };
      scan(PUBLIC);
      assert.deepEqual(callers, []);
    });

    it("the four browser PDF tools load the pdf-lib loader, not pdf-lib itself", () => {
      for (const [, page, script] of PDF_TOOLS) {
        const html = read("pages", page);
        assert.doesNotMatch(html, /pdf-lib\.min\.js/, page);
        assert.match(html, new RegExp(`<script src="/js/core/pdfLibLoader\\.js\\?v=1"></script>\\s*<script src="/js/tools/${script}\\.js\\?v=2"></script>`), page);
      }
      const loader = read("js", "core", "pdfLibLoader.js");
      assert.match(loader, /const SRC = "\/vendor\/pdf-lib\/pdf-lib\.min\.js\?v=1\.17\.1";/);
      assert.doesNotMatch(loader, /\bfetch\(|XMLHttpRequest|sendBeacon/, "the loader sends nothing anywhere");
    });
  });

  describe("cache headers", () => {
    let base, close;
    before(async () => { ({ base, close } = await startServer()); });
    after(async () => { env.isProduction = false; await close?.(); });

    async function cacheControl(url, production) {
      env.isProduction = production; // read per request by the static handler
      try {
        const res = await fetch(base + url, { redirect: "manual" });
        await res.arrayBuffer();
        return { status: res.status, cache: res.headers.get("cache-control") };
      } finally {
        env.isProduction = false;
      }
    }

    it("in production a versioned asset is cached for a year, immutable", async () => {
      for (const url of ["/js/core/icons.js?v=1", "/js/core/pdfLibLoader.js?v=1", "/css/style.css?v=6", "/vendor/pdf-lib/pdf-lib.min.js?v=1.17.1", "/js/tools/rotatePdf.js?v=2"]) {
        assert.deepEqual(await cacheControl(url, true), { status: 200, cache: YEAR }, url);
      }
    });

    it("unversioned assets, an empty ?v=, HTML pages and no-store pages are unchanged", async () => {
      for (const url of ["/js/core/analytics.js", "/css/style.css", "/css/style.css?v=", "/images/logo-160.png"]) {
        const { status, cache } = await cacheControl(url, true);
        assert.equal(status, 200, url);
        assert.doesNotMatch(cache, /immutable|31536000/, url);
      }
      assert.deepEqual(await cacheControl("/compress-pdf", true), { status: 200, cache: "public, max-age=300" });
      assert.deepEqual(await cacheControl("/rotate-pdf?v=1", true), { status: 200, cache: "public, max-age=300" });
      assert.equal((await cacheControl("/dashboard?v=1", true)).cache, "no-store");
      assert.equal((await cacheControl("/login", true)).cache, "no-store");
    });

    // Stage 5.3a: only the version the current pages and scripts reference gets the year.
    it("an old, unknown, empty or repeated ?v= gets no-cache, never the year", async () => {
      for (const url of ["/js/core/icons.js?v=0", "/css/style.css?v=5", "/js/tools/rotatePdf.js?v=1", "/vendor/pdf-lib/pdf-lib.min.js?v=1.17.0",
        "/css/style.css?v=", "/js/core/icons.js?v=1&v=2", "/js/core/analytics.js?v=1", "/images/logo-160.png?v=1"]) {
        assert.deepEqual(await cacheControl(url, true), { status: 200, cache: "no-cache" }, url);
      }
    });

    it("a version referenced only inside a script (pdf-lib, from pdfLibLoader.js) counts as current", async () => {
      assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC, "pages", "rotate-pdf.html"), "utf8"), /pdf-lib\.min\.js/);
      assert.deepEqual(await cacheControl("/vendor/pdf-lib/pdf-lib.min.js?v=1.17.1", true), { status: 200, cache: YEAR });
    });

    it("outside production nothing is cached for long", async () => {
      const { cache } = await cacheControl("/js/core/icons.js?v=1", false);
      assert.doesNotMatch(cache, /immutable|31536000/);
    });

    it("the old Lucide URL is gone", async () => {
      assert.equal((await cacheControl("/js/lucide.min.js", false)).status, 404);
    });
  });

  const skip = findBrowser() ? false : "no Chromium-based browser installed";
  describe("in a real browser", { skip, timeout: 300_000 }, () => {
    let base, close, browser, inputs;
    before(async () => {
      ({ base, close } = await startServer());
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-perf55-"));
      const pdf = await PDFDocument.create();
      for (let i = 0; i < 3; i += 1) pdf.addPage([300, 400]);
      fs.writeFileSync(path.join(inputs, "three.pdf"), await pdf.save());
      browser = await launchBrowser();
    });
    after(async () => {
      await browser?.close();
      await close?.();
      if (inputs) fs.rmSync(inputs, { recursive: true, force: true });
    });

    const pdfLibRequests = from => browser.events.slice(from)
      .filter(e => e.method === "Network.requestWillBeSent" && /pdf-lib/.test(e.params.request.url))
      .map(e => e.params.request.url);
    async function open(route) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      const from = browser.events.length;
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCPdfLib && !!document.querySelector('.upload-area')");
      await sleep(300);
      return from;
    }
    async function choose(name) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, name)] });
    }
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const scripts = () => browser.evaluate(`document.querySelectorAll('script[src*="pdf-lib"]').length`);

    it("each tool page loads without pdf-lib; the first intent loads it once", async () => {
      for (const [route] of PDF_TOOLS) {
        const from = await open(route);
        assert.equal(await browser.evaluate("typeof window.PDFLib"), "undefined", `${route}: no pdf-lib on page load`);
        assert.deepEqual(pdfLibRequests(from), [], `${route}: pdf-lib not requested on page load`);
        await browser.evaluate(`document.querySelector(".upload-area").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })), true`);
        await browser.waitFor("!!window.PDFLib", 15_000, `${route}: pdf-lib after pointerdown`);
        for (const type of ["mouseenter", "dragenter"]) {
          await browser.evaluate(`document.querySelector(".upload-area").dispatchEvent(new Event(${JSON.stringify(type)})), true`);
        }
        await browser.evaluate(`document.getElementById("fileInput").dispatchEvent(new FocusEvent("focus")), true`);
        await sleep(200);
        assert.equal(await scripts(), 1, `${route}: one pdf-lib script`);
        assert.deepEqual(pdfLibRequests(from).map(u => new URL(u).pathname + new URL(u).search), ["/vendor/pdf-lib/pdf-lib.min.js?v=1.17.1"], route);
      }
    });

    it("focus on the file input and hover on the upload area each start the load", async () => {
      for (const [expression, what] of [
        [`document.getElementById("fileInput").dispatchEvent(new FocusEvent("focus")), true`, "focus"],
        [`document.querySelector(".upload-area").dispatchEvent(new MouseEvent("mouseenter")), true`, "mouseenter"]
      ]) {
        await open("/rotate-pdf");
        assert.equal(await browser.evaluate("typeof window.PDFLib"), "undefined");
        await browser.evaluate(expression);
        await browser.waitFor("!!window.PDFLib", 15_000, what);
      }
    });

    it("choosing a file with no earlier intent loads pdf-lib, and the tools work", async () => {
      await open("/rotate-pdf");
      await choose("three.pdf");
      await browser.waitFor("!!window.PDFLib", 15_000, "pdf-lib after a file is chosen");
      await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "success"`, 20_000, "rotate result");
      for (const route of ["/organize-pdf", "/add-page-numbers", "/add-watermark"]) {
        await open(route);
        await choose("three.pdf");
        await browser.waitFor(`/3 pages found/.test(document.querySelector(".qc-tool-status")?.textContent || "")`, 20_000, `${route}: pages read`);
        assert.equal(await scripts(), 1, route);
      }
      assert.deepEqual(browser.problems(), []);
    });

    // Makes the next pdf-lib load fail as a network error would, without touching the server.
    const FAIL_NEXT_LOAD = `(() => {
      const append = document.head.appendChild.bind(document.head);
      document.head.appendChild = el => {
        if (el.tagName === "SCRIPT" && /pdf-lib/.test(el.src)) { setTimeout(() => el.dispatchEvent(new Event("error"))); return el; }
        return append(el);
      };
      window.__restoreAppend = () => { document.head.appendChild = append; };
      return true;
    })()`;
    const FAILED = "The PDF tool could not be loaded. Check your connection and try again.";

    it("Rotate: if pdf-lib fails to load, the file stays selected and the next try works", async () => {
      await open("/rotate-pdf");
      await browser.evaluate(FAIL_NEXT_LOAD);
      await choose("three.pdf");
      await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
      await browser.waitFor(`document.body.textContent.includes(${JSON.stringify(FAILED)})`, 15_000, "load failure shown");
      const kept = await browser.evaluate(`({ files: document.getElementById("fileInput").files.length, listed: document.querySelector(".qc-files")?.textContent || "" })`);
      assert.equal(kept.files, 1, "the file input still holds the file");
      assert.match(kept.listed, /three\.pdf/, "the file is still listed as selected");
      assert.equal(await browser.evaluate("typeof window.PDFLib"), "undefined");
      await browser.evaluate("window.__restoreAppend(), true");
      await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "success"`, 20_000, "rotate result after retry");
      assert.equal(await scripts(), 1);
    });

    it("Organize: if pdf-lib fails while reading, the submit button tries again and reads the pages", async () => {
      await open("/organize-pdf");
      await browser.evaluate(FAIL_NEXT_LOAD);
      await choose("three.pdf");
      await browser.waitFor(`(document.querySelector(".qc-tool-status")?.textContent || "").includes(${JSON.stringify(FAILED)})`, 15_000, "load failure shown");
      assert.equal((await status()).kind, "error");
      await browser.evaluate("window.__restoreAppend(), true");
      await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
      await browser.waitFor(`/3 pages found/.test(document.querySelector(".qc-tool-status")?.textContent || "")`, 20_000, "pages read after retry");
    });

    it("the icon pages build the same <svg> Lucide did", async () => {
      // /login: 5 since Stage 7.3 (the reset panel's show/hide eye).
      for (const [route, count] of [["/", 19], ["/login", 5], ["/register", 4]]) {
        await browser.navigate(base + route);
        await browser.waitFor("document.readyState === 'complete' && document.querySelectorAll('svg.lucide').length > 0");
        const icons = await browser.evaluate(`[...document.querySelectorAll("svg.lucide")].map(svg => ({
          name: svg.getAttribute("data-lucide"), cls: svg.getAttribute("class"),
          attrs: ["xmlns", "width", "height", "viewBox", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "aria-hidden"].map(a => svg.getAttribute(a)).join("|"),
          shapes: svg.children.length }))`);
        assert.equal(icons.length, count, route);
        assert.equal(await browser.evaluate("document.querySelectorAll('i[data-lucide]').length"), 0, `${route}: every icon replaced`);
        for (const icon of icons) {
          assert.ok(icon.cls.startsWith(`lucide lucide-${icon.name}`), `${route} ${icon.name}: ${icon.cls}`);
          assert.equal(icon.attrs, "http://www.w3.org/2000/svg|24|24|0 0 24 24|none|currentColor|2|round|round|true", `${route} ${icon.name}`);
          assert.ok(icon.shapes > 0, `${route} ${icon.name} has shapes`);
        }
      }
      assert.deepEqual(browser.problems(), []);
    });
  });
});
