// Stage 6.2: the 100 KB and 200 KB size targets on /compress-pdf (pages of their own in Stage 5.6).
// - /compress-pdf alone starts on Recommended with no target; #target-100kb and #target-200kb
//   (where the old pages redirect) preselect the level, show one sentence why, and make the
//   result say under/above the target. The user can still choose any level.
// - In a real browser against the isolated test server: the old links, the links on the page,
//   focus and scroll position on a phone-sized screen, real jobs; no page errors or CSP violations.
// - JPG to PDF is part of /image-to-pdf: two photos keep the order shown.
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
const HINT = {
  100: "Extreme is selected because 100 KB is a small limit. You can choose any level.",
  200: "Recommended is selected because it keeps images clearer than Extreme. You can choose any level."
};

describe("Stage 6.2 size targets and merged pages", () => {
  describe("markup", () => {
    const compress = read("pages/compress-pdf.html");

    it("/compress-pdf: no target and Recommended in the markup, every level offered, an empty hint", () => {
      assert.match(compress, /<form id="compressForm">/);
      const select = compress.match(/<select id="level" aria-describedby="levelHint">([\s\S]*?)<\/select>/)[1];
      const options = [...select.matchAll(/<option value="(\w+)"( selected)?>/g)];
      assert.deepEqual(options.map(m => m[1]), ["low", "recommended", "extreme"]);
      assert.deepEqual(options.filter(m => m[2]).map(m => m[1]), ["recommended"]);
      assert.match(compress, /<small id="levelHint" hidden><\/small>/);
    });

    it("/compress-pdf has a section and a link for each target, with no size promise", () => {
      for (const kb of [100, 200]) {
        assert.match(compress, new RegExp(`<h3 id="compress-pdf-to-${kb}kb"[^>]*>Compress a PDF to ${kb} KB</h3>`));
        assert.ok(compress.includes(`href="#compress-pdf-to-${kb}kb"`), "linked from the intro");
        assert.ok(compress.includes(`<a href="#target-${kb}kb">Set the tool to ${kb} KB</a>`));
        assert.doesNotMatch(compress, new RegExp(`id="target-${kb}kb"`), "the preset is not a scroll target");
      }
      assert.doesNotMatch(text(compress), /(?<!not )guaranteed|we guarantee|exactly \d+ ?KB|always (under|below)/i);
    });

    it("/image-to-pdf covers JPG to PDF in its title, H1 and intro", () => {
      const h = read("pages/image-to-pdf.html");
      for (const re of [/<title>([^<]+)<\/title>/, /<h1 id="toolTitle">([^<]+)<\/h1>/, /<p class="qtp-lead">([^<]+)<\/p>/]) assert.match(h.match(re)[1], /JPG to PDF/, String(re));
    });

    it("the guide and the header search open the targets on /compress-pdf", () => {
      for (const kb of [100, 200]) {
        assert.ok(read("pdf-tools-guide.html").includes(`href="/compress-pdf#target-${kb}kb"`));
        assert.ok(read("js/core/header.js").includes(`"/compress-pdf#target-${kb}kb"`));
      }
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

    async function open(route, { width = 1280, height = 900 } = {}) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate("about:blank"); // a #fragment alone would not load the page again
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

    const state = async () => JSON.parse(await browser.evaluate(`JSON.stringify({ url: location.pathname + location.search + location.hash,
      level: document.getElementById("level").value, target: document.getElementById("compressForm").dataset.targetKb || null,
      hint: document.getElementById("levelHint").hidden ? null : document.getElementById("levelHint").textContent,
      focus: document.activeElement?.id || null, scrollY: Math.round(scrollY) })`));
    // Where the tool is on the screen, below the sticky header.
    const view = async () => JSON.parse(await browser.evaluate(`JSON.stringify((() => { const box = s => document.querySelector(s).getBoundingClientRect();
      const header = box("#siteHeader"), form = box("#compressForm"), level = box("#level"), hint = box("#levelHint");
      const hit = document.elementFromPoint(level.left + level.width / 2, level.top + level.height / 2);
      return { headerBottom: header.bottom, formTop: form.top, levelTop: level.top, hintBottom: hint.bottom, height: innerHeight, onLevel: hit?.id === "level", overflow: document.documentElement.scrollWidth > innerWidth }; })())`));
    const click = selector => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(), true`);

    // Stage 6.4: the level names are short enough to be read in full on a 360 px phone.
    it("at 360 px every compression level label fits inside the menu", async () => {
      await open("/compress-pdf", { width: 360 });
      const labels = JSON.parse(await browser.evaluate(`JSON.stringify((() => { const s = document.getElementById("level"), st = getComputedStyle(s);
        const c = document.createElement("canvas").getContext("2d"); c.font = st.font;
        const room = s.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight) - 24; // 24: the arrow
        return [...s.options].map(o => [o.text, Math.ceil(c.measureText(o.text).width) <= room]); })())`));
      assert.deepEqual(labels, [["Low: best image quality", true], ["Recommended: balanced", true], ["Extreme: smallest file", true]]);
    });

    it("plain /compress-pdf starts on Recommended, with no target, hint, focus change or size line", async () => {
      await open("/compress-pdf");
      assert.deepEqual(await state(), { url: "/compress-pdf", level: "recommended", target: null, hint: null, focus: null, scrollY: 0 });
      await open("/compress-pdf#compress-pdf-to-100kb");
      const s = await state();
      assert.deepEqual([s.level, s.target, s.hint], ["recommended", null, null], "a section link sets nothing");
      assert.ok(s.scrollY > 0, "the section is shown");
      const top = await browser.evaluate(`document.getElementById("compress-pdf-to-100kb").getBoundingClientRect().top - document.getElementById("siteHeader").getBoundingClientRect().bottom`);
      assert.ok(top >= 0, `the heading is below the sticky header (${top} px)`);
      await open("/compress-pdf");
      await choose("letter.pdf");
      assert.ok(!(await run()).facts.some(f => f.startsWith("Your PDF is")), "no target line");
      assert.deepEqual(browser.problems(), []);
    });

    it("the old links open the tool at the top of the page with the preset, on a phone-sized screen too", async () => {
      for (const size of [{ width: 1280, height: 900 }, { width: 360, height: 740 }]) {
        for (const [kb, level] of [[100, "extreme"], [200, "recommended"]]) {
          await open(`/compress-pdf-to-${kb}kb?x=1`, size);
          assert.deepEqual(await state(), { url: `/compress-pdf?x=1#target-${kb}kb`, level, target: String(kb), hint: HINT[kb], focus: null, scrollY: 0 }, `${kb} KB at ${size.width}`);
        }
      }
    });

    it("the links on the page set the target, show the tool below the header and focus the level (360 × 740)", async () => {
      await open("/compress-pdf", { width: 360, height: 740 });
      for (const [kb, level] of [[100, "extreme"], [200, "recommended"], [100, "extreme"]]) {
        await click(`a[href="#target-${kb}kb"]`);
        await browser.waitFor(`document.getElementById("compressForm").dataset.targetKb === "${kb}"`);
        await sleep(200);
        const s = await state();
        assert.deepEqual([s.level, s.target, s.hint, s.focus], [level, String(kb), HINT[kb], "level"], `${kb} KB`);
        const v = await view();
        assert.ok(v.formTop >= v.headerBottom && v.levelTop >= v.headerBottom, `below the header: ${JSON.stringify(v)}`);
        assert.ok(v.hintBottom <= v.height, `the level and its hint are on the screen: ${JSON.stringify(v)}`);
        assert.ok(v.onLevel, "nothing covers the level");
        assert.equal(v.overflow, false, "no sideways scrolling");
      }
      // The same link again, after the user chose another level and scrolled away.
      await browser.evaluate(`(() => { document.getElementById("level").value = "low"; scrollTo(0, document.body.scrollHeight); document.activeElement.blur(); return true; })()`);
      await click('a[href="#target-100kb"]');
      await sleep(200);
      const s = await state();
      assert.deepEqual([s.level, s.focus], ["extreme", "level"]);
      assert.ok((await view()).onLevel);
      assert.deepEqual(browser.problems(), []);
    });

    it("by keyboard: Enter on the link moves focus to the level, and Tab goes on to the button", async () => {
      await open("/compress-pdf", { width: 360, height: 740 });
      const press = async (key, code, text) => {
        await browser.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code: key, windowsVirtualKeyCode: code, text });
        await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code });
        await sleep(200);
      };
      await browser.evaluate(`document.querySelector('a[href="#target-200kb"]').focus(), true`);
      await press("Enter", 13, "\r");
      const s = await state();
      assert.deepEqual([s.level, s.target, s.focus], ["recommended", "200", "level"]);
      await press("Tab", 9);
      assert.equal(await browser.evaluate(`document.activeElement.matches("#compressForm button[type=submit]")`), true);
    });

    it("the header search opens a target from /compress-pdf itself", async () => {
      await open("/compress-pdf");
      await browser.evaluate(`(() => { const i = document.getElementById("siteSearch"); i.value = "100 kb"; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#siteSearchResults a").click(); return true; })()`);
      await sleep(300);
      const s = await state();
      assert.deepEqual([s.url, s.level, s.target], ["/compress-pdf#target-100kb", "extreme", "100"]);
    });

    it("JPG to PDF: two photos in the order shown become a two-page PDF", async () => {
      await open("/jpg-to-pdf"); // redirects to /image-to-pdf
      assert.equal(await browser.evaluate("location.pathname"), "/image-to-pdf");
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
