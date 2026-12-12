// Phase 4 Stage 4.2 in a real headless browser, on the server-processed tool pages:
// - the upload limits from GET /api/limits are checked before anything is sent
//   (file count and total size at submit; per-file size is covered in
//   uploadInterface.test.js), with the same boundary as the server;
// - Cancel stops an upload (throttled connection) or a job waiting on the server,
//   announces "Cancelled" in the status line, returns focus to the file input, and
//   leaves the page usable; a double click sends one abort;
// - the Cancel button is a real, keyboard-reachable button with a visible focus ring;
// - the progress area with Cancel does not overflow at 360 px and 1280 px.
// "During processing" uses a stand-in for the job pool's run() in this test process
// only: it waits until the server aborts the request (what a long job would do), so
// the timing is deterministic and no real job runs. Skipped without a Chromium browser.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const { startServer, uploadsNow, fixtures } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const MB = 1024 * 1024;

describe("upload limits and Cancel on the tool pages (Stage 4.2)", { skip, timeout: 300_000 }, () => {
  let base;
  let close;
  let browser;
  let inputs;
  let downloads;
  let pool;
  let realRun;
  let aborts = 0;
  let started = 0; // jobs the stand-in pool has received

  before(async () => {
    ({ base, close } = await startServer());
    pool = require("../services/jobPool").getPool();
    realRun = pool.run;
    inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-cancel-inputs-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-cancel-downloads-"));
    const write = async (name, data) => fs.writeFileSync(path.join(inputs, name), await data);
    const tinyJpeg = await fixtures.jpeg(16, 16);
    for (let i = 1; i <= 21; i += 1) await write(`small-${String(i).padStart(2, "0")}.jpg`, tinyJpeg);
    // Not images: the browser checks size only; the server refuses the content (400).
    await write("big-a.jpg", Buffer.alloc(4 * MB, 0x20));
    await write("big-b.jpg", Buffer.alloc(4 * MB, 0x20));
    await write("big-c.jpg", Buffer.alloc(4 * MB, 0x20));
    await write("big-c-plus.jpg", Buffer.alloc(4 * MB + 1, 0x20));
    // Random pixels do not compress: ~1.4 MB, a slow upload under throttling.
    await write("noise.png", sharp(Buffer.from(Array.from({ length: 800 * 600 * 3 }, () => Math.floor(Math.random() * 256))),
      { raw: { width: 800, height: 600, channels: 3 } }).png().toBuffer());
    await write("two-pages.pdf", fixtures.textPdf(2));
    await write("one-page.pdf", fixtures.textPdf(1));
    // ~600 KB: a slow upload under throttling (Stage 4.2b). The browser checks size only.
    await write("slow.pdf", Buffer.concat([await fixtures.textPdf(1), Buffer.alloc(600 * 1024, 0x20)]));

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

  // A job that never finishes by itself: it ends only when the server aborts it.
  function holdJobsUntilAborted() {
    const { AbortedError } = require("../services/jobPool");
    pool.run = (tool, payload, { signal } = {}) => new Promise((resolve, reject) => {
      started += 1;
      signal.addEventListener("abort", () => { aborts += 1; reject(new AbortedError()); }, { once: true });
    });
  }
  const runJobsNormally = () => { pool.run = realRun; };
  // Cancel is clicked only once the server has started the job. A close in the few ms
  // between the upload arriving and the handler starting is not noticed by the server
  // (a separate, pre-existing finding of Stage 4.2), so these tests do not race it.
  async function jobStarted(before) {
    for (let i = 0; i < 200 && started === before; i += 1) await sleep(50);
    assert.ok(started > before, "the server started the job");
  }

  async function open(page, width = 1280) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
    await browser.navigate(`${base}/${page}`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
    await browser.waitFor(`performance.getEntriesByName(location.origin + "/api/limits").length > 0`, 10_000, "limits loaded");
    await sleep(200);
  }
  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
    await sleep(100);
  }
  const status = () => browser.evaluate(`(() => {
    const el = document.querySelector(".qc-tool-status");
    return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null;
  })()`);
  const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
  const requestsTo = route => browser.evaluate(`performance.getEntriesByType("resource").filter(e => e.name.endsWith(${JSON.stringify(route)})).length`);
  const cancelVisible = () => browser.waitFor(`(() => { const b = document.querySelector(".qc-cancel"); return b && !b.hidden && b.getBoundingClientRect().height > 0; })()`, 20_000, "Cancel shown");
  const pageState = () => browser.evaluate(`({
    progressHidden: document.querySelector(".progress").classList.contains("hidden"),
    cancelHidden: !document.querySelector(".qc-cancel") || document.querySelector(".qc-cancel").hidden,
    submitEnabled: !document.querySelector("form button[type=submit]").disabled,
    fileStatus: [...document.querySelectorAll(".qc-file-status")].map(el => el.textContent),
    focus: document.activeElement && document.activeElement.id
  })`);
  async function key(keyName, code, vk) {
    for (const type of ["keyDown", "keyUp"]) {
      await browser.send("Input.dispatchKeyEvent", { type, key: keyName, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && keyName === "Enter" ? { text: "\r" } : {}) });
    }
  }
  // Waits (bounded) for the server to finish every tool request, then lists what is left.
  async function settledUploads() {
    const { settled } = require("../services/fileToolsService");
    const result = await settled({ timeoutMs: 5000 });
    assert.ok(result.settled, `the server finished its requests (still pending: ${result.pending})`);
    let left = uploadsNow();
    for (let i = 0; i < 30 && left.length; i += 1) { await sleep(100); left = uploadsNow(); }
    return left;
  }

  /* ---------------------------------------------------------------- limits */

  it("Image to PDF refuses more files than the limit at submit and sends nothing", async () => {
    await open("image-to-pdf");
    await choose(...Array.from({ length: 21 }, (_, i) => `small-${String(i + 1).padStart(2, "0")}.jpg`));
    await submit();
    await browser.waitFor(`document.querySelector(".qc-tool-status[data-kind=error]") && !document.querySelector(".qc-tool-status").hidden`, 10_000, "error");
    assert.deepEqual(await status(), { kind: "error", text: "You chose 21 files; the limit is 20 per task." });
    assert.equal(await requestsTo("/convert"), 0, "no upload request was sent");
    assert.equal((await pageState()).submitEnabled, true, "the page is usable again");
  });

  it("refuses a task over the total limit at submit; exactly at the limit it is sent (same boundary as the server)", async () => {
    await open("image-to-pdf");
    await choose("big-a.jpg", "big-b.jpg", "big-c-plus.jpg"); // 12 MB + 1 byte
    await submit();
    await browser.waitFor(`document.querySelector(".qc-tool-status[data-kind=error]") && !document.querySelector(".qc-tool-status").hidden`, 10_000, "error");
    assert.deepEqual(await status(), { kind: "error", text: "These files are 12.1 MB together; the limit is 12 MB per task." });
    assert.equal(await requestsTo("/convert"), 0, "no upload request was sent");

    await choose("big-a.jpg", "big-b.jpg", "big-c.jpg"); // exactly 12 MB
    assert.equal(await status(), null, "no limit message for a task exactly at the limit");
    await submit();
    await browser.waitFor(`document.querySelector(".qc-tool-status[data-kind=error]") && !document.querySelector(".qc-tool-status").hidden`, 30_000, "server answer");
    assert.equal(await requestsTo("/convert"), 1, "the request was sent");
    assert.match((await status()).text, /is not a valid image/, "the server checked it (and refused the content, not the size)");
    assert.deepEqual(await settledUploads(), []);
  });

  /* ---------------------------------------------------------------- cancel */

  it("Cancel during a slow upload stops it, says so, returns focus, and a double click sends one abort", async () => {
    runJobsNormally();
    await open("compress-image");
    await choose("noise.png");
    await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 20 * 1024 });
    try {
      await submit();
      await cancelVisible();
      await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim() === "Uploading…"`, 10_000, "uploading");
      // Two clicks in the same moment: one abort, no stuck state.
      await browser.evaluate(`(() => { const b = document.querySelector(".qc-cancel"); b.click(); b.click(); return true; })()`);
      await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim().startsWith("Cancelled")`, 10_000, "cancelled");
    } finally {
      await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    assert.deepEqual(await status(), { kind: "info", text: "Cancelled. Your files are still selected." });
    const live = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live")]; })()`);
    assert.deepEqual(live, ["status", "polite"], "announced through the existing live region");
    assert.deepEqual(await pageState(), { progressHidden: true, cancelHidden: true, submitEnabled: true, fileStatus: ["Ready"], focus: "fileInput" });
    assert.deepEqual(await settledUploads(), [], "the server removed the partly received upload");

    // Not stuck: the same file converts normally afterwards.
    await submit();
    await browser.waitFor(`document.querySelector(".qc-tool-status[data-kind=success]") && !document.querySelector(".qc-tool-status").hidden`, 60_000, "success");
    assert.deepEqual(await settledUploads(), []);
  });

  // Stage 4.2b: Cancel during the upload costs the server nothing: no job, no files left,
  // nothing logged as an error. pool.run is only counted here (real jobs otherwise).
  it("Compress PDF: Cancel during the upload starts no job on the server and leaves no files", async () => {
    let jobsStarted = 0;
    pool.run = (...args) => { jobsStarted += 1; return realRun.apply(pool, args); };
    const logged = [];
    const orig = { error: console.error, warn: console.warn };
    console.error = (...a) => { logged.push(`error: ${a.map(String).join(" ")}`); orig.error(...a); };
    console.warn = (...a) => { logged.push(`warn: ${a.map(String).join(" ")}`); orig.warn(...a); };
    try {
      await open("compress-pdf");
      await choose("slow.pdf");
      await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 20 * 1024 });
      try {
        await submit();
        await cancelVisible();
        await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim() === "Uploading…"`, 10_000, "uploading");
        await sleep(500); // part of the file is on its way
        await browser.evaluate(`document.querySelector(".qc-cancel").click(), true`);
        await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim().startsWith("Cancelled")`, 10_000, "cancelled");
      } finally {
        await browser.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      }
      assert.deepEqual(await pageState(), { progressHidden: true, cancelHidden: true, submitEnabled: true, fileStatus: ["Ready"], focus: "fileInput" });
      assert.deepEqual(await settledUploads(), [], "the partial upload was removed");
      await sleep(300);
      assert.equal(jobsStarted, 0, "the server started no job");
      assert.deepEqual(logged, [], "the server logged no error or warning for the cancel");
    } finally {
      pool.run = realRun;
      Object.assign(console, orig);
    }
  });

  it("Cancel while the server works on the job: keyboard-reachable, visible focus, Enter cancels, the server job is aborted", async () => {
    holdJobsUntilAborted();
    aborts = 0;
    try {
      await open("compress-pdf");
      await choose("two-pages.pdf");
      const before = started;
      await submit();
      await cancelVisible();
      await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim() === "Processing…"`, 20_000, "processing");
      await jobStarted(before);
      const kind = await browser.evaluate(`(() => { const b = document.querySelector(".qc-cancel"); return [b.tagName, b.type, b.textContent, b.disabled]; })()`);
      assert.deepEqual(kind, ["BUTTON", "button", "Cancel", false]);

      // Keyboard: Tab from the file input reaches Cancel (the busy controls are disabled).
      await browser.evaluate(`document.getElementById("fileInput").focus(), true`);
      let reached = false;
      for (let i = 0; i < 8 && !reached; i += 1) {
        await key("Tab", "Tab", 9);
        reached = await browser.evaluate(`document.activeElement === document.querySelector(".qc-cancel")`);
      }
      assert.ok(reached, "Tab reaches the Cancel button");
      const ring = await browser.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth), focusVisible: document.activeElement.matches(":focus-visible") }; })()`);
      assert.ok(ring.focusVisible && ring.style !== "none" && ring.width > 0, `visible focus ring: ${JSON.stringify(ring)}`);

      await key("Enter", "Enter", 13);
      await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim().startsWith("Cancelled")`, 10_000, "cancelled");
      assert.deepEqual(await status(), { kind: "info", text: "Cancelled. Your files are still selected." });
      assert.deepEqual(await pageState(), { progressHidden: true, cancelHidden: true, submitEnabled: true, fileStatus: ["Ready"], focus: "fileInput" });
      for (let i = 0; i < 30 && aborts === 0; i += 1) await sleep(100);
      assert.equal(aborts, 1, "the server aborted the job exactly once");
      assert.deepEqual(await settledUploads(), [], "the server removed the job's files");
    } finally {
      runJobsNormally();
    }
    // Not stuck: the real job runs now.
    await submit();
    await browser.waitFor(`document.querySelector(".qc-tool-status[data-kind=success]") && !document.querySelector(".qc-tool-status").hidden`, 60_000, "success");
  });

  /* ---------------------------------------------------------------- layout */

  for (const [page, names] of [["compress-pdf", ["two-pages.pdf"]], ["merge-pdf", ["two-pages.pdf", "one-page.pdf"]]]) {
    for (const width of [360, 1280]) {
      it(`${page} at ${width}px: the progress area with Cancel fits without horizontal overflow`, async () => {
        holdJobsUntilAborted();
        try {
          await open(page, width);
          await choose(...names);
          const before = started;
          await submit();
          await cancelVisible();
          await jobStarted(before);
          const m = await browser.evaluate(`(() => {
            const b = document.querySelector(".qc-cancel").getBoundingClientRect();
            const card = document.querySelector(".qtp-card").getBoundingClientRect();
            return {
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              inViewport: b.left >= 0 && b.right <= innerWidth,
              inCard: b.left >= card.left - 0.5 && b.right <= card.right + 0.5,
              height: b.height
            };
          })()`);
          assert.equal(m.overflow, 0, `${page} @${width}: no horizontal overflow`);
          assert.ok(m.inViewport && m.inCard, `${page} @${width}: Cancel inside the card and viewport ${JSON.stringify(m)}`);
          assert.ok(m.height >= 44, `${page} @${width}: Cancel is at least 44px tall (${m.height})`);
          await browser.evaluate(`document.querySelector(".qc-cancel").click(), true`);
          await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim().startsWith("Cancelled")`, 10_000, "cancelled");
          assert.deepEqual(await settledUploads(), []);
        } finally {
          runJobsNormally();
        }
      });
    }
  }

  it("no page errors, console errors or CSP violations", () => {
    assert.deepEqual(browser.problems(), []);
  });
});
