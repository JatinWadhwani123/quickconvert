// Stage 5.6: JPG to PDF, Compress PDF to 100 KB and Compress PDF to 200 KB.
// - The pages: served, own title/description/canonical, one H1, no "guaranteed"/"exactly" size claims,
//   the preselected level is only a default with a one-sentence reason, linked from the guide, the
//   parent pages, the sitemap and the header search (not the menus).
// - In a real browser against the isolated test server: real jobs on each page; the size line says
//   under/above the page's own target; "Still too big?" only when above (no "Try Extreme" after Extreme);
//   the next-step link never suggests the same tool; no page errors or CSP violations.
// /compress-pdf's own result panel is pinned in resultExperience.test.js ("Compress PDF: result…").
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer, fixtures, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const read = file => fs.readFileSync(path.join(PUBLIC, file), "utf8").replace(/\r\n/g, "\n");
const text = s => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const PAGES = {
  "/jpg-to-pdf": { file: "pages/jpg-to-pdf.html", parent: "pages/image-to-pdf.html" },
  "/compress-pdf-to-100kb": { file: "pages/compress-pdf-to-100kb.html", parent: "pages/compress-pdf.html", kb: 100, level: "extreme" },
  "/compress-pdf-to-200kb": { file: "pages/compress-pdf-to-200kb.html", parent: "pages/compress-pdf.html", kb: 200, level: "recommended" }
};

describe("Stage 5.6 pages", () => {
  describe("markup", () => {
    for (const [route, page] of Object.entries(PAGES)) {
      it(`${route}: own title, description, canonical and one H1, with no size promise`, () => {
        const h = read(page.file);
        const title = text(h.match(/<title>([\s\S]*?)<\/title>/)[1]);
        const description = h.match(/<meta name="description"\s+content="([^"]+)">/)[1];
        const h1s = [...h.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map(m => text(m[1]));
        assert.equal(h1s.length, 1);
        assert.equal(h.match(/<link rel="canonical" href="([^"]+)">/)[1], `https://quickconvert.online${route}`);
        const parent = read(page.parent);
        assert.notEqual(title, text(parent.match(/<title>([\s\S]*?)<\/title>/)[1]));
        assert.notEqual(description, parent.match(/<meta name="description"\s+content="([^"]+)">/)[1]);
        assert.ok(description.length <= 155, `description ${description.length} characters`);
        for (const s of [title, h1s[0], description]) assert.doesNotMatch(s, /guarantee|exactly|always/i, s);
        assert.doesNotMatch(text(h), /(?<!not )guaranteed|we guarantee|exactly \d+ ?KB|always (under|below)/i, "only \"not guaranteed\" may appear");
      });
    }

    for (const route of ["/compress-pdf-to-100kb", "/compress-pdf-to-200kb"]) {
      it(`${route}: the target and level are a default the user can change, with one sentence why`, () => {
        const { file, kb, level } = PAGES[route];
        const h = read(file);
        assert.match(h, new RegExp(`<form id="compressForm" data-target-kb="${kb}">`));
        const select = h.match(/<select id="level" aria-describedby="levelHint">([\s\S]*?)<\/select>/)[1];
        const options = [...select.matchAll(/<option value="(\w+)"( selected)?>/g)];
        assert.deepEqual(options.map(m => m[1]), ["low", "recommended", "extreme"], "every level is offered");
        assert.deepEqual(options.filter(m => m[2]).map(m => m[1]), [level], "one default");
        assert.doesNotMatch(select, /disabled/);
        const hint = text(h.match(/<small id="levelHint">([\s\S]*?)<\/small>/)[1]);
        assert.match(hint, /is selected because .+\. You can choose any level\.$/);
        assert.equal(hint.split(". ").length, 2, "one reason sentence, then the choice");
      });
    }

    it("is linked from the guide, the parent pages, the sitemap and the header search, not the menus", () => {
      const guide = read("pdf-tools-guide.html");
      for (const route of Object.keys(PAGES)) assert.ok(guide.includes(`href="${route}"`), `guide links ${route}`);
      assert.ok(read("pages/image-to-pdf.html").includes('href="/jpg-to-pdf"'));
      for (const route of ["/compress-pdf-to-100kb", "/compress-pdf-to-200kb"]) assert.ok(read("pages/compress-pdf.html").includes(`href="${route}"`));
      const sitemap = read("sitemap.xml");
      const header = read("pages/index.html").match(/<header class="qch"[\s\S]*?<\/header>/)[0];
      const search = read("js/core/header.js");
      for (const route of Object.keys(PAGES)) {
        assert.ok(sitemap.includes(`<loc>https://quickconvert.online${route}</loc>`), `sitemap ${route}`);
        assert.ok(!header.includes(`href="${route}"`), `${route} is not in the menus`);
        assert.ok(search.includes(`"${route}"`), `${route} is in the header search`);
      }
      assert.equal(read("pages/index.html").includes("/jpg-to-pdf"), false, "no homepage change");
    });
  });

  describe("in a real browser", { skip, timeout: 600_000 }, () => {
    let base, close, browser, inputs, downloads;

    before(async () => {
      ({ base, close } = await startServer());
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-target-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-target-downloads-"));
      const write = async (name, data) => fs.writeFileSync(path.join(inputs, name), await data);
      await write("letter.pdf", fixtures.textPdf(1));
      await write("photo-1.jpg", fixtures.jpeg(800, 600));
      await write("photo-2.jpg", fixtures.jpeg(600, 800));
      // Two pages of random noise: stays well above 200 KB at every level, so "above" is certain.
      const doc = await PDFDocument.create();
      for (let i = 0; i < 2; i += 1) {
        const jpg = await sharp(crypto.randomBytes(1400 * 1400 * 3), { raw: { width: 1400, height: 1400, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
        const image = await doc.embedJpg(jpg);
        doc.addPage([1400, 1400]).drawImage(image, { x: 0, y: 0, width: 1400, height: 1400 });
      }
      await write("noise.pdf", doc.save());
      browser = await launchBrowser();
      await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    });

    after(async () => {
      await browser?.close();
      await close?.();
      await require("../services/jobPool").getPool().close();
      for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    async function open(route) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
      await sleep(200);
    }
    async function choose(...names) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
      await sleep(100);
    }
    async function nextDownload(timeoutMs = 90_000) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
        if (done) { done.seen = true; return fs.readFileSync(path.join(downloads, done.params.guid)); }
        const error = await browser.evaluate(`(() => { const s = document.querySelector(".qc-tool-status[data-kind=error]"); return s && !s.hidden ? s.textContent : null; })()`);
        if (error) throw new Error(`page reported an error: ${error}`);
        await sleep(100);
      }
      throw new Error(`no download within ${timeoutMs} ms`);
    }
    async function run() {
      await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
      const data = await nextDownload();
      await browser.waitFor(`!!document.querySelector(".qc-result:not([hidden])")`, 10_000, "result panel");
      const result = JSON.parse(await browser.evaluate(`JSON.stringify((() => { const p = document.querySelector(".qc-result");
        const next = p.querySelector(".qc-result-next");
        return { facts: [...p.querySelectorAll(".qc-result-facts li")].map(li => li.textContent), next: next.hidden ? null : next.querySelector("a").getAttribute("href") }; })())`));
      return { data, ...result };
    }
    const fmt = bytes => browser.evaluate(`QCTools.formatBytes(${bytes})`);
    const sizeLine = async (bytes, kb) => `Your PDF is ${await fmt(bytes)}: ${bytes < kb * 1024 ? "under" : bytes === kb * 1024 ? "exactly" : "above"} ${kb} KB`;

    it("JPG to PDF: two photos in the order shown become a two-page PDF", async () => {
      await open("/jpg-to-pdf");
      await choose("photo-1.jpg", "photo-2.jpg");
      const { data, facts, next } = await run();
      const pdf = await PDFDocument.load(data);
      assert.equal(pdf.getPageCount(), 2);
      assert.deepEqual(pdf.getPages().map(p => p.getWidth() > p.getHeight()), [true, false], "page order follows the list");
      assert.deepEqual(facts, [], "no size line here; the server sends no stats for Image to PDF (as on /image-to-pdf)");
      assert.equal(next, "/compress-pdf");
      assert.deepEqual(browser.problems(), []);
    });

    it("Compress PDF to 100 KB: Extreme by default; a small file is reported under 100 KB", async () => {
      await open("/compress-pdf-to-100kb");
      assert.equal(await browser.evaluate(`document.getElementById("level").value`), "extreme");
      await choose("letter.pdf");
      const { data, facts, next } = await run();
      assert.ok(data.length < 100 * 1024);
      assert.ok(facts.includes(await sizeLine(data.length, 100)), facts.join(" | "));
      assert.ok(!facts.some(f => f.startsWith("Still too big?")));
      assert.equal(next, "/merge-pdf", "does not suggest Compress PDF again");
      assert.deepEqual(browser.problems(), []);
    });

    it("Compress PDF to 100 KB: above the target, without suggesting Extreme again", async () => {
      await open("/compress-pdf-to-100kb");
      await choose("noise.pdf");
      const { data, facts } = await run();
      assert.ok(data.length > 100 * 1024, `${data.length} bytes`);
      assert.ok(facts.includes(await sizeLine(data.length, 100)), facts.join(" | "));
      assert.ok(facts.includes("Still too big? Remove pages with Organize PDF, or split it with Split PDF."), facts.join(" | "));
      assert.deepEqual(browser.problems(), []);
    });

    it("Compress PDF to 200 KB: Recommended by default, the user's own choice is used, and above suggests Extreme", async () => {
      await open("/compress-pdf-to-200kb");
      assert.equal(await browser.evaluate(`document.getElementById("level").value`), "recommended");
      await browser.evaluate(`(() => { const s = document.getElementById("level"); s.value = "low"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await choose("noise.pdf");
      // Record the level in the form data the page really sends.
      await browser.evaluate(`(() => { window.__levels = []; const send = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function (body) { if (body instanceof FormData) window.__levels.push(body.get("level")); return send.call(this, body); }; return true; })()`);
      const { data, facts } = await run();
      assert.deepEqual(JSON.parse(await browser.evaluate("JSON.stringify(window.__levels)")), ["low"], "the level the user chose is sent");
      assert.ok(data.length > 200 * 1024, `${data.length} bytes`);
      assert.ok(facts.includes(await sizeLine(data.length, 200)), facts.join(" | "));
      assert.ok(facts.includes("Still too big? Try Extreme, remove pages with Organize PDF, or split it with Split PDF."), facts.join(" | "));
      assert.deepEqual(browser.problems(), []);
    });
  });
});
