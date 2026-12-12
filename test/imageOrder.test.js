// Phase 4 Stage 4.3: Image to PDF lets the user set the page order with ↑/↓ (the same
// row controls as Merge PDF), and the PDF follows that order.
// Order proof: each test image has its own size, and with "Same as image" pages and no
// margin each PDF page is exactly its image's size, so the page sizes read back with
// pdf-lib give the page order. Covers: the server keeps the upload order; moving,
// edge buttons, renumbering, the announcement and focus; keyboard use; buttons off
// while a job runs and back after Cancel; Remove and a new choice; layout at 360/1280
// px with a long file name and 20 images. Skipped without a Chromium browser.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer, upload, uploadsNow } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";

// Image name → [width, height]; every size is different.
const SIZES = { "a.png": [200, 100], "b.png": [300, 150], "c.png": [400, 200] };
const LONG = `${"a-very-long-image-file-name-with-no-spaces-".repeat(3)}end.png`;
const image = ([width, height], color = "#0b6b6d") => sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

async function pageSizes(bytes) {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map(page => { const { width, height } = page.getSize(); return [Math.round(width), Math.round(height)]; });
}
const sizesOf = names => names.map(name => SIZES[name]);

describe("Image to PDF page order (Stage 4.3)", { timeout: 300_000 }, () => {
  let base;
  let close;
  let pool;
  let realRun;
  let started = 0;

  before(async () => {
    ({ base, close } = await startServer());
    pool = require("../services/jobPool").getPool();
    realRun = pool.run;
  });

  after(async () => {
    if (pool) pool.run = realRun;
    await close?.();
    await pool?.close();
  });

  // Server side: the pages follow the order the files were uploaded in.
  it("the server builds the pages in upload order", async () => {
    for (const order of [["a.png", "b.png", "c.png"], ["c.png", "a.png", "b.png"]]) {
      const files = await Promise.all(order.map(async name => ({ data: await image(SIZES[name]), type: "image/png", name, field: "files" })));
      const res = await upload(base, "/convert", files, { pageSize: "fit", margin: "none" });
      assert.equal(res.status, 200, `upload ${order}`);
      assert.deepEqual(await pageSizes(res.body), sizesOf(order), `pages follow ${order.join(", ")}`);
    }
  });

  describe("in a real browser", { skip }, () => {
    let browser;
    let inputs;
    let downloads;

    before(async () => {
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-order-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-order-downloads-"));
      for (const [name, size] of Object.entries(SIZES)) fs.writeFileSync(path.join(inputs, name), await image(size));
      fs.writeFileSync(path.join(inputs, LONG), await image([120, 80]));
      const small = await image([16, 16], "#f4b740");
      for (let i = 1; i <= 19; i += 1) fs.writeFileSync(path.join(inputs, `img-${String(i).padStart(2, "0")}.png`), small);
      browser = await launchBrowser();
      await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
      await browser.send("Network.setBlockedURLs", { urls: ["https://*", "http://*.com/*"] });
    });

    after(async () => {
      pool.run = realRun;
      await browser?.close();
      for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    // A job that only ends when the server aborts it (no real work), for busy states.
    function holdJobs() {
      const { AbortedError } = require("../services/jobPool");
      pool.run = (tool, payload, { signal } = {}) => new Promise((resolve, reject) => {
        started += 1;
        signal.addEventListener("abort", () => reject(new AbortedError()), { once: true });
      });
    }

    async function open(width = 1280) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(`${base}/image-to-pdf`);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
      await browser.waitFor(`performance.getEntriesByName(location.origin + "/api/limits").length > 0`, 10_000, "limits loaded");
      await sleep(200);
      // "Same as image" pages with no margin: page size = image size (the order proof).
      await browser.evaluate(`document.getElementById("pageSize").value = "fit"; document.getElementById("margin").value = "none"; true`);
    }
    async function choose(...names) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
      await sleep(150);
    }
    const rows = () => browser.evaluate(`[...document.querySelectorAll(".qc-files:not([hidden]) .qc-file")].map(li => {
      const [up, down, remove] = li.querySelectorAll(".pdf-item-actions button");
      return { badge: li.querySelector(".qc-file-badge").textContent, name: li.querySelector(".qc-file-name").textContent,
        up: up && !up.disabled, down: down && !down.disabled, remove: remove && !remove.disabled };
    })`);
    const names = async () => (await rows()).map(r => r.name);
    const click = label => browser.evaluate(`(() => { const b = document.querySelector('.qc-files button[aria-label=${JSON.stringify(label)}]'); b.click(); return true; })()`);
    const focused = () => browser.evaluate(`document.activeElement?.getAttribute("aria-label") || document.activeElement?.id || ""`);
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
    async function key(keyName, code, vk) {
      for (const type of ["keyDown", "keyUp"]) {
        await browser.send("Input.dispatchKeyEvent", { type, key: keyName, code, windowsVirtualKeyCode: vk, ...(type === "keyDown" && keyName === "Enter" ? { text: "\r" } : {}) });
      }
    }
    async function nextDownload(timeoutMs = 60_000) {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
        if (done) {
          done.seen = true;
          return fs.readFileSync(path.join(downloads, done.params.guid));
        }
        const state = await status();
        if (state?.kind === "error") throw new Error(`page reported an error: ${state.text}`);
        await sleep(100);
      }
      throw new Error(`no download within ${timeoutMs} ms`);
    }
    async function settledUploads() {
      const { settled } = require("../services/fileToolsService");
      const result = await settled({ timeoutMs: 5000 });
      assert.ok(result.settled, `the server finished its requests (still pending: ${result.pending})`);
      return uploadsNow();
    }

    it("lists the images numbered in order, with ↑ off on the first row and ↓ off on the last", async () => {
      await open();
      await choose("a.png", "b.png", "c.png");
      assert.deepEqual(await rows(), [
        { badge: "1.", name: "a.png", up: false, down: true, remove: true },
        { badge: "2.", name: "b.png", up: true, down: true, remove: true },
        { badge: "3.", name: "c.png", up: true, down: false, remove: true }
      ]);
      const labels = await browser.evaluate(`[...document.querySelectorAll(".qc-files .qc-file")[1].querySelectorAll("button")].map(b => [b.tagName, b.type, b.getAttribute("aria-label")])`);
      assert.deepEqual(labels, [["BUTTON", "button", "Move b.png up"], ["BUTTON", "button", "Move b.png down"], ["BUTTON", "button", "Remove b.png"]]);
      assert.equal(await browser.evaluate(`document.querySelector(".qc-files").getAttribute("aria-label")`), "Selected images, in page order");
    });

    it("moving announces the new position and keeps focus on the moved image; the PDF follows the new order (real conversion)", async () => {
      await open();
      await choose("a.png", "b.png", "c.png");
      await click("Move c.png up");
      assert.deepEqual(await names(), ["a.png", "c.png", "b.png"]);
      assert.deepEqual(await status(), { kind: "info", text: "c.png moved to position 2 of 3." });
      assert.equal(await focused(), "Move c.png up", "focus stays on the moved image's button");
      await click("Move c.png up");
      assert.deepEqual(await names(), ["c.png", "a.png", "b.png"]);
      assert.deepEqual(await status(), { kind: "info", text: "c.png moved to position 1 of 3." });
      assert.equal(await focused(), "Move c.png down", "at the top, ↑ is off, so focus moves to ↓");
      assert.deepEqual((await rows()).map(r => r.badge), ["1.", "2.", "3."], "renumbered");
      const live = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live")]; })()`);
      assert.deepEqual(live, ["status", "polite"], "announced through the existing live region");

      await submit();
      const pdf = await nextDownload();
      assert.deepEqual(await pageSizes(pdf), sizesOf(["c.png", "a.png", "b.png"]), "page order = list order");
      assert.deepEqual(await names(), ["c.png", "a.png", "b.png"], "the order is kept after the conversion");
      assert.deepEqual(await settledUploads(), []);
    });

    it("works from the keyboard: Enter on ↓ moves the image and focus follows it (real conversion)", async () => {
      await open();
      await choose("a.png", "b.png", "c.png");
      await browser.evaluate(`document.querySelector('.qc-files button[aria-label="Move a.png down"]').focus(), true`);
      await key("Enter", "Enter", 13);
      await sleep(100);
      assert.deepEqual(await names(), ["b.png", "a.png", "c.png"]);
      assert.equal(await focused(), "Move a.png down");
      await key("Enter", "Enter", 13);
      await sleep(100);
      assert.deepEqual(await names(), ["b.png", "c.png", "a.png"]);
      assert.equal(await focused(), "Move a.png up", "at the bottom, ↓ is off, so focus moves to ↑");
      const ring = await browser.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth), visible: document.activeElement.matches(":focus-visible") }; })()`);
      assert.ok(ring.visible && ring.style !== "none" && ring.width > 0, `visible focus ring ${JSON.stringify(ring)}`);
      await submit();
      assert.deepEqual(await pageSizes(await nextDownload()), sizesOf(["b.png", "c.png", "a.png"]));
      assert.deepEqual(await settledUploads(), []);
    });

    it("one image: both move buttons are off; Remove renumbers the rest; a new choice replaces the list", async () => {
      await open();
      await choose("b.png");
      assert.deepEqual(await rows(), [{ badge: "1.", name: "b.png", up: false, down: false, remove: true }]);
      await choose("a.png", "b.png", "c.png");
      assert.deepEqual(await names(), ["a.png", "b.png", "c.png"], "a new choice replaces the selection, as before");
      await click("Remove a.png");
      assert.deepEqual(await rows(), [
        { badge: "1.", name: "b.png", up: false, down: true, remove: true },
        { badge: "2.", name: "c.png", up: true, down: false, remove: true }
      ]);
      assert.equal(await focused(), "Remove b.png", "focus goes to the row now in that place");
      await click("Remove c.png");
      await click("Remove b.png");
      assert.deepEqual(await rows(), []);
      assert.equal(await focused(), "fileInput", "with no images left, focus returns to the file input");
    });

    it("all row buttons are off while the job runs; after Cancel they are back, with the order and edge states kept", async () => {
      holdJobs();
      try {
        await open();
        await choose("a.png", "b.png", "c.png");
        await click("Move c.png up");
        const before = started;
        await submit();
        await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim() === "Processing…"`, 20_000, "processing");
        for (let i = 0; i < 100 && started === before; i += 1) await sleep(50);
        assert.ok(started > before, "the server started the job");
        assert.ok((await rows()).every(r => !r.up && !r.down && !r.remove), "no reordering or removing during a job");
        await browser.evaluate(`document.querySelector(".qc-cancel").click(), true`);
        await browser.waitFor(`document.querySelector(".qc-tool-status").textContent.trim().startsWith("Cancelled")`, 10_000, "cancelled");
        assert.deepEqual(await rows(), [
          { badge: "1.", name: "a.png", up: false, down: true, remove: true },
          { badge: "2.", name: "c.png", up: true, down: true, remove: true },
          { badge: "3.", name: "b.png", up: true, down: false, remove: true }
        ]);
        assert.deepEqual(await settledUploads(), []);
      } finally {
        pool.run = realRun;
      }
    });

    it("Start over after a conversion clears the list", async () => {
      await open();
      await choose("a.png", "b.png");
      await submit();
      await nextDownload();
      const startOver = await browser.evaluate(`(() => { const b = [...document.querySelectorAll("button")].find(x => /start over/i.test(x.textContent) && x.offsetParent); if (!b) return false; b.click(); return true; })()`);
      assert.ok(startOver, "a Start over button is shown");
      await sleep(150);
      assert.deepEqual(await rows(), []);
      assert.deepEqual(await settledUploads(), []);
    });

    for (const width of [360, 1280]) {
      it(`at ${width}px, 20 images including a long name fit without horizontal overflow`, async () => {
        await open(width);
        await choose(LONG, ...Array.from({ length: 19 }, (_, i) => `img-${String(i + 1).padStart(2, "0")}.png`));
        assert.equal((await rows()).length, 20);
        const m = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const out = [];
          for (const li of document.querySelectorAll(".qc-files .qc-file")) {
            const r = li.getBoundingClientRect();
            if (r.left < card.left - 0.5 || r.right > card.right + 0.5) out.push("row outside card: " + li.querySelector(".qc-file-name").textContent);
            for (const b of li.querySelectorAll("button")) {
              const br = b.getBoundingClientRect();
              if (br.left < r.left - 0.5 || br.right > r.right + 0.5) out.push("button outside row: " + b.getAttribute("aria-label"));
              if (br.width < 44 || br.height < 44) out.push("button under 44px: " + b.getAttribute("aria-label") + " " + br.width + "x" + br.height);
            }
          }
          const name = document.querySelector(".qc-files .qc-file-name");
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, problems: out,
            nameFits: name.scrollWidth <= name.clientWidth + 1 };
        })()`);
        assert.equal(m.overflow, 0, `@${width}: no horizontal overflow`);
        assert.deepEqual(m.problems, [], `@${width}`);
        assert.ok(m.nameFits, `@${width}: the long name wraps inside its row`);
      });
    }

    it("no page errors, console errors or CSP violations", () => {
      assert.deepEqual(browser.problems(), []);
    });
  });
});
