// Phase 4 Stage 4.8: the homepage "Images to PDF" quick convert now behaves like the
// Image to PDF page: the upload limits are checked in the browser before sending,
// photos over 16 MP are reduced in the browser first (with a note), and a Cancel
// button stops the job. Its idle look is unchanged (Cancel only appears during a job).
// Proof: the job pool's run() is wrapped to record what the server received, or to
// hold a job until the server aborts it. Skipped without a Chromium browser.
//
// The server runs inside the test-runner process (see tools.test.js), so this file uses
// the same 600 MB test-only memory budget. Production limits are unchanged.
process.env.JOB_MEMORY_LIMIT_MB ??= "600";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const sha = buffer => crypto.createHash("sha256").update(buffer).digest("hex");

describe("Homepage quick convert: limits, large photos and Cancel (Stage 4.8)", { skip, timeout: 300_000 }, () => {
  let base;
  let close;
  let pool;
  let realRun;
  let browser;
  let inputs;
  let downloads;
  const received = [];
  let aborts = 0;
  let maxFileBytes;

  before(async () => {
    ({ base, close } = await startServer());
    pool = require("../services/jobPool").getPool();
    realRun = pool.run;
    maxFileBytes = (await (await fetch(`${base}/api/limits`)).json()).maxFileBytes;
    inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-homeqc-inputs-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-homeqc-downloads-"));
    fs.writeFileSync(path.join(inputs, "big.jpg"), await sharp({ create: { width: 5000, height: 4000, channels: 3, background: { r: 200, g: 220, b: 235 } } }).jpeg({ quality: 85 }).toBuffer());
    fs.writeFileSync(path.join(inputs, "small.jpg"), await sharp({ create: { width: 800, height: 600, channels: 3, background: "#0b6b6d" } }).jpeg().toBuffer());
    fs.writeFileSync(path.join(inputs, "too-large.jpg"), Buffer.alloc(maxFileBytes + 1)); // only its size matters
    browser = await launchBrowser();
    await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    await browser.send("Network.setBlockedURLs", { urls: ["https://*", "http://*.com/*"] });
  });

  after(async () => {
    if (pool) pool.run = realRun;
    await browser?.close();
    await close?.();
    await pool?.close();
    for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function recordJobs() {
    pool.run = async (tool, payload, options) => {
      received.push(await Promise.all(payload.inputs.map(async input => ({ name: input.originalName, bytes: await fs.promises.readFile(input.path) }))));
      return realRun.call(pool, tool, payload, options);
    };
  }
  // A job that only ends when the server aborts it (the client cancelled).
  function holdJobs() {
    const { AbortedError } = require("../services/jobPool");
    pool.run = (tool, payload, { signal } = {}) => new Promise((resolve, reject) => {
      received.push(payload.inputs.map(input => ({ name: input.originalName })));
      signal.addEventListener("abort", () => { aborts += 1; reject(new AbortedError()); }, { once: true });
    });
  }

  async function open(width = 1280) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await browser.navigate(`${base}/`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCDownscale && !!document.getElementById('quickUploadInput')");
    await sleep(200);
  }
  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#quickUploadInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
  }
  const state = () => browser.evaluate(`({
    title: document.getElementById("quickUploadTitle").textContent,
    text: document.getElementById("quickUploadText").textContent,
    kind: document.getElementById("quickUploadDrop").dataset.state || "",
    cancelHidden: document.getElementById("quickUploadCancel").hidden,
    cancelDisabled: document.getElementById("quickUploadCancel").disabled,
    focused: document.activeElement?.id || ""
  })`);
  async function nextDownload(timeoutMs = 120_000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
      if (done) {
        done.seen = true;
        return fs.readFileSync(path.join(downloads, done.params.guid));
      }
      const s = await state();
      if (s.kind === "error") throw new Error(`page reported an error: ${s.title}: ${s.text}`);
      await sleep(150);
    }
    throw new Error("no download");
  }

  it("idle: the quick convert looks as before; the Cancel button is a real, hidden <button>", async () => {
    await open();
    const s = await browser.evaluate(`(() => {
      const c = document.getElementById("quickUploadCancel");
      return { tag: c.tagName, type: c.type, hidden: c.hidden, shown: getComputedStyle(c).display,
        progressHidden: document.getElementById("quickUploadProgress").hidden,
        title: document.getElementById("quickUploadTitle").textContent };
    })()`);
    assert.deepEqual(s, { tag: "BUTTON", type: "button", hidden: true, shown: "none", progressHidden: true, title: "Drop images here" });
  });

  it("a file over the upload limit is refused in the browser; nothing is sent", async () => {
    recordJobs();
    await open();
    const before = received.length;
    await choose("too-large.jpg");
    await browser.waitFor(`document.getElementById("quickUploadTitle").textContent === "Too large to upload"`, 10_000);
    const s = await state();
    assert.equal(s.kind, "error");
    assert.match(s.text, /too-large\.jpg/);
    assert.match(s.text, /limit/i);
    assert.equal(received.length, before, "no job reached the server");
    const posts = await browser.evaluate(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/convert")).length`);
    assert.equal(posts, 0, "no upload request was made");
    assert.equal(s.cancelHidden, true);
  });

  it("a 20 MP photo is reduced to 16 MP before upload, the note says so, and the PDF holds it", async () => {
    recordJobs();
    await open();
    await choose("big.jpg");
    const pdf = await PDFDocument.load(await nextDownload());
    assert.equal(pdf.getPageCount(), 1);
    const meta = await sharp(received.at(-1)[0].bytes).metadata();
    assert.deepEqual([meta.width, meta.height], [4472, 3577]);
    assert.ok(received.at(-1)[0].bytes.length < fs.statSync(path.join(inputs, "big.jpg")).size, "request body smaller");
    const s = await state();
    assert.equal(s.title, "PDF downloaded");
    assert.match(s.text, /^This photo was over 16 megapixels, so it was reduced in your browser before upload: big\.jpg 5000 × 4000 → 4472 × 3577 px \(20\.0 → 16\.0 megapixels\)\. Click or drop more images to convert again\.$/);
    assert.equal(s.cancelHidden, true, "Cancel hidden again");
  });

  it("a small photo is sent byte for byte, with the old message", async () => {
    recordJobs();
    await open();
    await choose("small.jpg");
    await nextDownload();
    assert.equal(sha(received.at(-1)[0].bytes), sha(fs.readFileSync(path.join(inputs, "small.jpg"))));
    const s = await state();
    assert.equal(s.text, "Click or drop more images to convert again.");
  });

  it("Cancel: stops the job once (even on a double click), says Cancelled, returns focus, and the next conversion works", async () => {
    holdJobs();
    await open();
    const abortsBefore = aborts;
    await choose("small.jpg");
    await browser.waitFor(`document.getElementById("quickUploadText").textContent === "Creating your PDF…"`, 20_000, "processing");
    let s = await state();
    assert.equal(s.cancelHidden, false, "Cancel shown during the job");
    assert.equal(s.cancelDisabled, false);
    // Keyboard: Cancel is reachable with Tab from the file input, and has a visible focus style.
    await browser.evaluate(`document.getElementById("quickUploadInput").focus(), true`);
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const ring = await browser.evaluate(`(() => { const c = document.activeElement; const st = getComputedStyle(c);
      return { id: c.id, visible: c.matches(":focus-visible") && (st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0 || st.boxShadow !== "none") }; })()`);
    assert.deepEqual(ring, { id: "quickUploadCancel", visible: true }, "Tab reaches Cancel, with a visible focus ring");
    await browser.evaluate(`(() => { const c = document.getElementById("quickUploadCancel"); c.click(); c.click(); return true; })()`);
    await browser.waitFor(`document.getElementById("quickUploadTitle").textContent === "Cancelled"`, 10_000, "cancelled");
    await sleep(500);
    s = await state();
    assert.equal(s.text, "Nothing was converted. Click or drop images to try again.");
    assert.equal(s.cancelHidden, true);
    assert.equal(s.focused, "quickUploadInput", "focus back on the upload area");
    assert.equal(aborts - abortsBefore, 1, "the server job was aborted exactly once");
    assert.equal(await browser.evaluate(`document.getElementById("quickUploadText").getAttribute("aria-live")`), "polite", "announced by the live text");

    recordJobs(); // not stuck: the next conversion works
    await choose("small.jpg");
    await nextDownload();
    assert.equal((await state()).title, "PDF downloaded");
  });

  for (const width of [360, 1280]) {
    it(`at ${width}px the Cancel button fits during a job, with no horizontal overflow`, async () => {
      holdJobs();
      await open(width);
      await choose("small.jpg");
      await browser.waitFor(`!document.getElementById("quickUploadCancel").hidden`, 20_000, "cancel shown");
      const m = await browser.evaluate(`(() => {
        const c = document.getElementById("quickUploadCancel").getBoundingClientRect();
        const box = document.querySelector(".qhp-upload").getBoundingClientRect();
        return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, inside: c.left >= box.left - 0.5 && c.right <= box.right + 0.5, height: c.height };
      })()`);
      assert.equal(m.overflow, 0, "no horizontal overflow");
      assert.ok(m.inside, "Cancel sits inside the upload card");
      assert.ok(m.height >= 44, `touch target ${m.height}px`);
      await browser.evaluate(`document.getElementById("quickUploadCancel").click(), true`);
      await browser.waitFor(`document.getElementById("quickUploadTitle").textContent === "Cancelled"`, 10_000);
    });
  }
});
