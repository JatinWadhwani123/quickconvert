// Phase 3: the result and download experience on the ten tool pages, in a real
// headless browser against the isolated test server (see helpers.js). Real files go
// through the page's own <input type=file>, real jobs run, and every download the
// browser saves is read back from disk and checked.
// Covers: the result panel appears only after the job really succeeded; it names the
// real file and size and only facts the server or browser reported; the automatic
// download and "Download again" save the same bytes (the object URL stays valid);
// Back keeps files and options, Start over clears this tool's files only and revokes
// the URL; failures keep the files and offer the right retry path (Try again only for
// temporary failures); PDF to JPG/PNG stay in the browser; repeated jobs reuse one
// panel and one set of listeners; layout at five widths; keyboard focus; no page
// errors, CSP violations or responses from outside the machine.
// Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer, fixtures, readZip } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const LONG_PDF = "quarterly-report-for-the-finance-and-operations-team-final-version-2026.pdf";
const WIDTHS = [375, 768, 1024, 1280, 1440];
const pdfPages = async buffer => (await PDFDocument.load(buffer)).getPageCount();
const starts = (buffer, bytes) => bytes.every((byte, i) => buffer[i] === byte);
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47];
const ZIP = [0x50, 0x4b, 0x03, 0x04];

describe("tool-page result and download experience in a real browser", { skip, timeout: 600_000 }, () => {
  let base;
  let close;
  let browser;
  let inputs;
  let downloads;

  before(async () => {
    ({ base, close } = await startServer());
    inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-tool-inputs-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-tool-downloads-"));
    const write = async (name, data) => fs.writeFileSync(path.join(inputs, name), await data);
    await write(LONG_PDF, fixtures.textPdf(1));
    await write("two-pages.pdf", fixtures.textPdf(2));
    await write("three-pages.pdf", fixtures.textPdf(3));
    await write("images.pdf", fixtures.imagePdf());
    await write("report.docx", fixtures.docx({}));
    await write("photo.jpg", fixtures.jpeg(800, 600));
    await write("logo.png", fixtures.transparentPng());
    await write("broken.pdf", Buffer.from("%PDF-1.7\n1 0 obj <<>> garbage without xref or trailer\n"));
    for (const width of [200, 300]) {
      const doc = await PDFDocument.create();
      doc.addPage([width, 500]);
      await write(`w${width}.pdf`, doc.save());
    }
    browser = await launchBrowser();
    await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
  });

  after(async () => {
    await browser?.close();
    await close?.();
    await require("../services/jobPool").getPool().close();
    for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function open(page, width = 1280) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await browser.navigate(`${base}/${page}`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
    await sleep(300); // module scripts (pdf.js) attach their handlers
  }

  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
    await sleep(100);
  }

  const set = (selector, value) => browser.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);

  const click = selector => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(), true`);
  const submit = () => click("form button[type=submit]");
  const downloadCount = () => browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;

  // The next completed download, read from disk.
  async function nextDownload(timeoutMs = 90_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
      if (done) {
        done.seen = true;
        const begin = browser.events.find(e => e.method === "Browser.downloadWillBegin" && e.params.guid === done.params.guid);
        return { name: begin?.params.suggestedFilename, data: fs.readFileSync(path.join(downloads, done.params.guid)) };
      }
      const error = await browser.evaluate(`(() => { const s = document.querySelector(".qc-tool-status[data-kind=error]"); return s && !s.hidden ? s.textContent : null; })()`);
      if (error) throw new Error(`page reported an error: ${error}`);
      await sleep(100);
    }
    throw new Error(`no download within ${timeoutMs} ms`);
  }

  const panel = () => browser.evaluate(`(() => {
    const p = document.querySelector(".qc-result");
    if (!p || p.hidden) return null;
    const text = s => p.querySelector(s)?.textContent.trim() || "";
    const link = p.querySelector(".qc-result-download");
    const next = p.querySelector(".qc-result-next");
    return {
      title: text(".qc-result-title"), name: text(".qc-result-name"), meta: text(".qc-result-meta"),
      facts: p.querySelector(".qc-result-facts").hidden ? [] : [...p.querySelectorAll(".qc-result-facts li")].map(li => li.textContent),
      notice: p.querySelector(".qc-result-notice").hidden ? null : text(".qc-result-notice"),
      href: link.getAttribute("href"), download: link.getAttribute("download"),
      next: next.hidden ? null : next.querySelector("a")?.getAttribute("href"),
      focused: document.activeElement?.className || "",
      status: document.querySelector(".qc-tool-status")?.dataset.kind || "",
      panels: document.querySelectorAll(".qc-result").length
    };
  })()`);

  const fmt = bytes => browser.evaluate(`QCTools.formatBytes(${bytes})`);

  // Records which object URLs the page releases. (Reading a blob: URL with fetch()
  // to see whether it still works is not possible here: the site's CSP blocks it.)
  const watchRevokes = () => browser.evaluate(`(() => {
    window.__revoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = url => { window.__revoked.push(url); return revoke(url); };
    return true;
  })()`);
  const revoked = url => browser.evaluate(`window.__revoked.includes(${JSON.stringify(url)})`);

  // Runs a job and returns the automatic download plus the panel shown for it.
  async function run() {
    const before = downloadCount();
    await submit();
    const file = await nextDownload();
    assert.equal(downloadCount(), before + 1, "exactly one automatic download");
    await browser.waitFor(`!!document.querySelector(".qc-result:not([hidden])")`, 10_000, "result panel");
    return { file, result: await panel() };
  }

  // "Download again" saves the same bytes as the automatic download.
  async function downloadAgain(file) {
    await sleep(1500); // the object URL must outlive the automatic download
    assert.equal(await browser.evaluate(`(window.__revoked || []).includes(document.querySelector(".qc-result-download").href)`), false);
    await click(".qc-result-download");
    const again = await nextDownload();
    assert.equal(again.name, file.name);
    assert.ok(again.data.equals(file.data), "Download again saves the same file");
  }

  // Checks the panel against the real downloaded file.
  async function expectPanel(result, file, { ext, facts, next }) {
    assert.equal(result.title, "Your file is ready");
    assert.equal(result.name, file.name, "the panel names the downloaded file");
    assert.equal(result.download, file.name);
    assert.match(result.href, /^blob:/);
    assert.equal(result.meta, `${ext} · ${await fmt(file.data.length)}`, "type and real size");
    assert.deepEqual(result.facts, facts);
    assert.equal(result.next, next);
    assert.equal(result.panels, 1);
    assert.equal(result.status, "success");
    assert.match(result.focused, /qc-result-title/, "focus moves to the result heading");
  }

  /* ------------------------------------------------- the ten tools, end to end */

  it("Compress PDF: result, real stats, Download again", async () => {
    await open("compress-pdf");
    await choose("images.pdf");
    const { file, result } = await run();
    assert.equal(await pdfPages(file.data), await pdfPages(fs.readFileSync(path.join(inputs, "images.pdf"))));
    const input = fs.statSync(path.join(inputs, "images.pdf")).size;
    const facts = file.data.length < input
      ? [`${Math.round((1 - file.data.length / input) * 100)}% smaller (${await fmt(input)} → ${await fmt(file.data.length)})`]
      : [];
    await expectPanel(result, file, { ext: "PDF", facts, next: "/merge-pdf" });
    await downloadAgain(file);
  });

  it("Compress image: result with the real reduction", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    const { file, result } = await run();
    assert.ok(starts(file.data, JPEG));
    const input = fs.statSync(path.join(inputs, "photo.jpg")).size;
    assert.ok(file.data.length < input);
    await expectPanel(result, file, {
      ext: "JPG", next: "/image-to-pdf",
      facts: [`${Math.round((1 - file.data.length / input) * 100)}% smaller (${await fmt(input)} → ${await fmt(file.data.length)})`]
    });
    await downloadAgain(file);
  });

  it("Merge PDF: result in list order, page count from the server", async () => {
    await open("merge-pdf");
    await choose("w200.pdf", "w300.pdf");
    await click('[aria-label="Move w300.pdf up"]');
    const { file, result } = await run();
    const merged = await PDFDocument.load(file.data);
    assert.deepEqual(merged.getPages().map(p => Math.round(p.getWidth())), [300, 200]);
    await expectPanel(result, file, { ext: "PDF", facts: ["2 pages"], next: "/compress-pdf" });
    await downloadAgain(file);
  });

  it("Split PDF: result with the extracted page count", async () => {
    await open("split-pdf");
    await choose("three-pages.pdf");
    await set("#splitMode", "extract");
    await set("#pageRange", "1,3");
    const { file, result } = await run();
    assert.equal(await pdfPages(file.data), 2);
    await expectPanel(result, file, { ext: "PDF", facts: ["2 pages"], next: "/compress-pdf" });
  });

  it("Image to PDF: result for a two-page PDF", async () => {
    await open("image-to-pdf");
    await choose("photo.jpg", "logo.png");
    const { file, result } = await run();
    assert.equal(await pdfPages(file.data), 2);
    await expectPanel(result, file, { ext: "PDF", facts: [], next: "/compress-pdf" }); // the server sends no stats here
  });

  it("PDF to JPG: three pages in the browser give a ZIP; no upload", async () => {
    await open("pdf-to-jpg");
    await choose("three-pages.pdf");
    const posts = () => browser.events.filter(e => e.method === "Network.requestWillBeSent" && e.params.request.method === "POST").length;
    const before = posts();
    const { file, result } = await run();
    assert.ok(starts(file.data, ZIP));
    const entries = readZip(file.data);
    assert.equal(entries.length, 3);
    await expectPanel(result, file, { ext: "ZIP", facts: ["3 pages converted in your browser — nothing was uploaded", "3 JPG images in the ZIP"], next: null });
    assert.equal(posts(), before, "nothing was sent to the server");
    await downloadAgain(file);
  });

  it("PDF to PNG: one page gives a PNG with a next step", async () => {
    await open("pdf-to-png");
    await choose(LONG_PDF);
    const { file, result } = await run();
    assert.ok(starts(file.data, PNG));
    await expectPanel(result, file, { ext: "PNG", facts: ["1 page converted in your browser — nothing was uploaded"], next: "/compress-image" });
  });

  it("PDF to Word: result says how many PDF pages the text came from", async () => {
    await open("pdf-to-word");
    await choose("three-pages.pdf");
    const { file, result } = await run();
    assert.ok(starts(file.data, ZIP), "a .docx is a ZIP");
    await expectPanel(result, file, { ext: "DOCX", facts: ["Text from 3 PDF pages"], next: null });
  });

  it("Word to PDF: no optional facts are invented", async () => {
    await open("word-to-pdf");
    await choose("report.docx");
    const { file, result } = await run();
    assert.ok(file.data.subarray(0, 5).toString() === "%PDF-");
    await expectPanel(result, file, { ext: "PDF", facts: [], next: "/compress-pdf" });
    assert.equal(result.notice, null, "no notice unless the server sent one");
  });

  it("Image resizer: result with the real dimensions", async () => {
    await open("image-resizer");
    await choose("photo.jpg");
    await set("#resizeMode", "fit");
    await set("#width", "400");
    const { file, result } = await run();
    const meta = await sharp(file.data).metadata();
    assert.deepEqual([meta.width, meta.height], [400, 300]);
    await expectPanel(result, file, { ext: "JPG", facts: ["400 × 300 px"], next: "/compress-image" });
  });

  /* ------------------------------------------------------ success timing */

  it("never shows the result before the server's response has fully arrived", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    await browser.evaluate(`(() => {
      window.__events = [];
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener("load", e => window.__events.push({ what: "load", t: e.timeStamp, status: this.status }));
        return send.apply(this, args);
      };
      const panel = document.querySelector(".qc-result");
      new MutationObserver(() => {
        window.__events.push({ what: panel.hidden ? "hidden" : "shown", t: performance.now(), state: document.querySelector("form").dataset.state });
      }).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
      return true;
    })()`);
    await run();
    const events = await browser.evaluate("window.__events");
    const load = events.find(e => e.what === "load");
    const shown = events.find(e => e.what === "shown");
    assert.equal(load.status, 200);
    assert.ok(shown.t >= load.t, "shown after the response loaded");
    assert.equal(shown.state, "done");
    assert.ok(!events.some(e => e.what === "shown" && e.t < load.t));
  });

  /* --------------------------------------------- back, start over, repeat */

  it("Back keeps the files, order and options; running again gives a new result in the same panel", async () => {
    await open("split-pdf");
    await choose("three-pages.pdf");
    await set("#splitMode", "extract");
    await set("#pageRange", "2");
    await watchRevokes();
    const first = await run();
    assert.equal(await revoked(first.result.href), false, "the file is kept while its result is shown");
    assert.equal(await pdfPages(first.file.data), 1);
    await click(".qc-result-back");
    const back = await browser.evaluate(`({
      result: document.querySelector(".qc-result").hidden, files: [...document.querySelectorAll(".qc-file-name")].map(n => n.textContent),
      mode: document.getElementById("splitMode").value, range: document.getElementById("pageRange").value,
      focused: document.activeElement?.type, formShown: getComputedStyle(document.querySelector(".upload-area")).display !== "none",
      linkHref: document.querySelector(".qc-result-download").getAttribute("href")
    })`);
    assert.deepEqual(back, { result: true, files: ["three-pages.pdf"], mode: "extract", range: "2", focused: "submit", formShown: true, linkHref: null });
    assert.equal(await revoked(first.result.href), true, "leaving the panel releases the old file");

    await set("#pageRange", "1,3");
    const second = await run();
    assert.equal(await pdfPages(second.file.data), 2, "the new options were used");
    assert.notEqual(second.result.href, first.result.href);
    assert.equal(second.result.panels, 1);
    await downloadAgain(second.file);
  });

  it("Merge PDF: Back keeps the order; Start over clears only the file list", async () => {
    await open("merge-pdf");
    await choose("w200.pdf", "w300.pdf");
    await click('[aria-label="Move w300.pdf up"]');
    await run();
    await click(".qc-result-back");
    assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll("#pdfList .qc-file-name")].map(n => n.textContent)`), ["w300.pdf", "w200.pdf"]);
    await submit();
    await nextDownload();
    await browser.waitFor(`!!document.querySelector(".qc-result:not([hidden])")`);

    await watchRevokes();
    const url = (await panel()).href;
    await click(".qc-result-reset");
    const reset = await browser.evaluate(`({
      result: document.querySelector(".qc-result").hidden, files: document.querySelectorAll("#pdfList li").length,
      text: document.getElementById("uploadText").textContent, input: document.getElementById("fileInput").value,
      focused: document.activeElement?.id, status: document.querySelector(".qc-tool-status").hidden
    })`);
    assert.deepEqual(reset, { result: true, files: 0, text: "Drag & drop PDF files here", input: "", focused: "fileInput", status: true });
    assert.equal(await revoked(url), true, "Start over releases the file");

    await choose("w200.pdf", "w300.pdf");
    const { file } = await run();
    assert.deepEqual((await PDFDocument.load(file.data)).getPages().map(p => Math.round(p.getWidth())), [200, 300], "a fresh list after Start over");
  });

  it("Start over keeps a tool's options and works for browser-side tools", async () => {
    await open("image-resizer");
    await choose("photo.jpg");
    await set("#resizeMode", "fit");
    await set("#width", "320");
    await run();
    await click(".qc-result-reset");
    const kept = await browser.evaluate(`({ mode: document.getElementById("resizeMode").value, width: document.getElementById("width").value, files: document.querySelectorAll(".qc-file").length })`);
    assert.deepEqual(kept, { mode: "fit", width: "320", files: 0 });
    await submit();
    assert.equal(await browser.evaluate(`document.querySelector(".qc-tool-status").textContent`), "Choose a file first.");

    await open("pdf-to-jpg");
    await choose("two-pages.pdf");
    await run();
    await click(".qc-result-reset");
    assert.equal(await browser.evaluate(`document.querySelectorAll(".qc-file").length`), 0);
    await choose(LONG_PDF);
    const { file } = await run();
    assert.ok(starts(file.data, JPEG), "one page gives a JPEG after Start over");
  });

  it("choosing new files from the result view returns to the form", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    await run();
    await choose("logo.png");
    const s = await browser.evaluate(`({ result: document.querySelector(".qc-result").hidden, files: [...document.querySelectorAll(".qc-file-name")].map(n => n.textContent), href: document.querySelector(".qc-result-download").getAttribute("href") })`);
    assert.deepEqual(s, { result: true, files: ["logo.png"], href: null });
  });

  /* -------------------------------------------------------------- failures */

  it("a damaged file: the server's message, files kept, no Try again, a way to choose another file", async () => {
    await open("compress-pdf");
    await choose("broken.pdf");
    const before = downloadCount();
    await submit();
    await browser.waitFor(`!!document.querySelector(".qc-retry:not([hidden])")`, 30_000, "retry help");
    const s = await browser.evaluate(`({
      kind: document.querySelector(".qc-tool-status").dataset.kind, result: document.querySelector(".qc-result").hidden,
      again: document.querySelector(".qc-retry-again").hidden, focused: document.activeElement?.className,
      text: document.querySelector(".qc-retry-text").textContent, files: document.querySelectorAll(".qc-file").length
    })`);
    assert.deepEqual(s, {
      kind: "error", result: true, again: true, focused: "qc-retry-reset", files: 1,
      text: "Your files are still selected. Choose a different file or change the options, then try again."
    });
    await sleep(300);
    assert.equal(downloadCount(), before, "no download on failure");

    await click(".qc-retry-reset");
    assert.deepEqual(await browser.evaluate(`({ files: document.querySelectorAll(".qc-file").length, help: document.querySelector(".qc-retry").hidden, focused: document.activeElement?.id })`),
      { files: 0, help: true, focused: "fileInput" });
    await choose("images.pdf");
    const { result } = await run();
    assert.equal(result.title, "Your file is ready");
    assert.equal(await browser.evaluate(`document.querySelector(".qc-retry").hidden`), true);
  });

  it("a network failure offers Try again, which succeeds once the connection is back", async () => {
    await open("pdf-to-word");
    await choose("three-pages.pdf");
    await browser.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
      await submit();
      await browser.waitFor(`!!document.querySelector(".qc-retry:not([hidden])")`, 30_000, "retry help");
    } finally {
      await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    const s = await browser.evaluate(`({
      status: document.querySelector(".qc-tool-status").textContent, again: document.querySelector(".qc-retry-again").hidden,
      focused: document.activeElement?.className, text: document.querySelector(".qc-retry-text").textContent
    })`);
    assert.deepEqual(s, {
      status: "Network error. Check your connection and try again.", again: false, focused: "qc-retry-again",
      text: "This may be a temporary problem. Your files are still selected, so you can try again."
    });
    const before = downloadCount();
    await click(".qc-retry-again");
    const file = await nextDownload();
    assert.ok(starts(file.data, ZIP));
    assert.equal(downloadCount(), before + 1);
    await browser.waitFor(`!!document.querySelector(".qc-result:not([hidden])")`);
    assert.equal(await browser.evaluate(`document.querySelector(".qc-retry").hidden`), true);
  });

  it("PDF to PNG: a damaged PDF fails in the browser without Try again", async () => {
    await open("pdf-to-png");
    await choose("broken.pdf");
    await submit();
    await browser.waitFor(`!!document.querySelector(".qc-retry:not([hidden])")`, 30_000, "retry help");
    assert.deepEqual(await browser.evaluate(`({ status: document.querySelector(".qc-tool-status").textContent, again: document.querySelector(".qc-retry-again").hidden, result: document.querySelector(".qc-result").hidden })`),
      { status: "This file is not a valid PDF or is damaged.", again: true, result: true });
  });

  /* -------------------------------------------------- layout and keyboard */

  for (const width of WIDTHS) {
    it(`at ${width}px the result view fits, wraps a long file name and has easy targets`, async () => {
      await open("pdf-to-png", width);
      await choose(LONG_PDF);
      await run();
      const s = await browser.evaluate(`(() => {
        const card = document.querySelector(".qtp-card").getBoundingClientRect();
        const p = document.querySelector(".qc-result");
        const outside = [...p.querySelectorAll("*")].filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < card.left - 0.5 || r.right > card.right + 0.5); }).length;
        const name = p.querySelector(".qc-result-name");
        const small = [...p.querySelectorAll("a, button")].filter(el => el.getClientRects().length && !el.closest("p"))
          .map(el => el.getBoundingClientRect()).filter(r => r.width < 44 || r.height < 44).length;
        const visibleFormParts = [...document.querySelector("form").children].filter(el => !el.matches(".qc-result, .qc-tool-status") && getComputedStyle(el).display !== "none").length;
        return { scrollWidth: document.documentElement.scrollWidth, innerWidth, outside, nameWhole: name.scrollWidth <= name.clientWidth + 1, nameText: name.textContent, small, visibleFormParts };
      })()`);
      assert.ok(s.scrollWidth <= s.innerWidth, `scrollWidth ${s.scrollWidth} > ${s.innerWidth}`);
      assert.equal(s.outside, 0, "nothing sticks out of the card");
      assert.equal(s.nameText, LONG_PDF.replace(/\.pdf$/, "-page-1.png"));
      assert.ok(s.nameWhole, "the long file name is shown in full");
      assert.equal(s.small, 0, "buttons and links are at least 44x44");
      assert.equal(s.visibleFormParts, 0, "the form is out of the way while the result is shown");
    });
  }

  it("keyboard: Tab from the result heading reaches Download again, Back and Start over, with visible focus", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    await run();
    const order = [];
    for (let i = 0; i < 3; i += 1) {
      for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await sleep(150);
      order.push(await browser.evaluate(`({ cls: document.activeElement.className, outline: getComputedStyle(document.activeElement).outlineStyle })`));
    }
    assert.deepEqual(order.map(o => o.cls.split(" ")[0]), ["qc-result-download", "qc-result-back", "qc-result-reset"]);
    assert.ok(order.every(o => o.outline !== "none"), `focus is visible: ${JSON.stringify(order)}`);
    // Enter on Start over (keyboard) resets and moves focus to the file input.
    for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
    await sleep(150);
    assert.equal(await browser.evaluate("document.activeElement.id"), "fileInput");
  });

  it("the success text is announced through the status line and names the real file", async () => {
    await open("pdf-to-word");
    await choose("three-pages.pdf");
    const { file } = await run();
    const s = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return { role: el.getAttribute("role"), live: el.getAttribute("aria-live"), hidden: el.hidden, text: el.textContent }; })()`);
    assert.deepEqual(s, {
      role: "status", live: "polite", hidden: false,
      text: `Done: ${file.name} (${await fmt(file.data.length)}) is ready. Your download should start automatically.`
    });
    assert.equal(await browser.evaluate(`document.querySelector(".qc-result").getAttribute("aria-labelledby") === document.querySelector(".qc-result-title").id`), true);
  });

  /* -------------------------------------------- listeners, errors, network */

  it("repeated jobs reuse one panel and one set of listeners", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    for (let i = 0; i < 3; i += 1) {
      await run();
      await click(".qc-result-back");
    }
    const r = await browser.send("Runtime.evaluate", {
      includeCommandLineAPI: true, returnByValue: true,
      expression: `(() => {
        const n = (sel, type) => (getEventListeners(document.querySelector(sel))[type] || []).length;
        return { panels: document.querySelectorAll(".qc-result").length, statuses: document.querySelectorAll(".qc-tool-status").length,
                 back: n(".qc-result-back", "click"), reset: n(".qc-result-reset", "click"), submit: n("form", "submit"), change: n("#fileInput", "change") };
      })()`
    });
    assert.deepEqual(r.result.value, { panels: 1, statuses: 1, back: 1, reset: 1, submit: 1, change: 1 });
  });

  it("no page errors, console errors, CSP violations or responses from outside the machine", () => {
    assert.deepEqual(browser.problems(), []);
    const consoleErrors = browser.events.filter(e => e.method === "Runtime.consoleAPICalled" && e.params.type === "error");
    assert.deepEqual(consoleErrors.map(e => JSON.stringify(e.params.args).slice(0, 200)), []);
    const external = browser.events.filter(e => e.method === "Network.responseReceived" && !isLocal(e.params.response.url));
    assert.deepEqual(external.map(e => e.params.response.url), []);
  });
});
