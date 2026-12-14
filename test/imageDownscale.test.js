// Phase 4 Stage 4.5: on Image to PDF and Compress Image, photos over 16 megapixels are
// reduced in the browser before upload (public/js/core/imageDownscale.js).
// Proof method: the job pool's run() is wrapped to record the exact bytes the server
// received for each job, before the real job runs. Covers: a 20 MP photo arrives at
// most 16 MP and smaller; a small photo arrives byte for byte; EXIF orientation is
// applied (the received image is upright, with no rotation tag); the fallbacks (decode
// failure, a low-memory device) send the original unchanged; the page says what was
// reduced and by how much; and the outputs are still correct. Skipped without a
// Chromium browser.
//
// This file runs the server inside the test-runner process (see tools.test.js): a
// 16 MP job plus the runner's own memory can reach the Free-plan watchdog (400 MB), so
// this file uses the same 600 MB test-only budget. Production limits are unchanged.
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
const RED = { r: 220, g: 30, b: 30 };

// A 5000 × 4000 (20 MP) photo with a red block in its top-left corner. With EXIF
// orientation 6 it is SHOWN as 4000 × 5000, with the block in the top-right corner.
async function photo({ width = 5000, height = 4000, orientation } = {}) {
  const block = await sharp({ create: { width: 600, height: 600, channels: 3, background: RED } }).png().toBuffer();
  let image = sharp({ create: { width, height, channels: 3, background: { r: 200, g: 220, b: 235 } } })
    .composite([{ input: block, left: 0, top: 0 }])
    .jpeg({ quality: 85 });
  if (orientation) image = image.withMetadata({ orientation });
  return image.toBuffer();
}

// Mean color of a square region of an image buffer (after applying any EXIF tag).
// Extract to a buffer first: sharp's stats() ignores an extract() in the same pipeline
// and measures the whole image (checked in Stage 4.5, run s45-diag-color).
async function regionColor(buffer, { left, top, size }) {
  const region = await sharp(buffer).rotate().extract({ left, top, width: size, height: size }).toBuffer();
  const { channels } = await sharp(region).stats();
  return { r: Math.round(channels[0].mean), g: Math.round(channels[1].mean), b: Math.round(channels[2].mean) };
}
const isRed = c => c.r > 180 && c.g < 80 && c.b < 80;

describe("Large photos are reduced in the browser before upload (Stage 4.5)", { skip, timeout: 300_000 }, () => {
  let base;
  let close;
  let pool;
  let realRun;
  let browser;
  let inputs;
  let downloads;
  const received = []; // per job: [{ name, bytes }]

  before(async () => {
    ({ base, close } = await startServer());
    pool = require("../services/jobPool").getPool();
    realRun = pool.run;
    pool.run = async (tool, payload, options) => {
      received.push(await Promise.all(payload.inputs.map(async input => ({ name: input.originalName, bytes: await fs.promises.readFile(input.path) }))));
      return realRun.call(pool, tool, payload, options);
    };
    inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-downscale-inputs-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-downscale-downloads-"));
    fs.writeFileSync(path.join(inputs, "big.jpg"), await photo());
    fs.writeFileSync(path.join(inputs, "rotated.jpg"), await photo({ orientation: 6 }));
    fs.writeFileSync(path.join(inputs, "small.jpg"), await sharp({ create: { width: 1200, height: 800, channels: 3, background: "#0b6b6d" } }).jpeg().toBuffer());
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

  const original = name => fs.readFileSync(path.join(inputs, name));
  const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);

  async function open(route, setup = "") {
    await browser.navigate(`${base}${route}`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCDownscale && !!document.getElementById('fileInput')");
    await browser.waitFor(`performance.getEntriesByName(location.origin + "/api/limits").length > 0`, 10_000, "limits loaded");
    if (setup) await browser.evaluate(`${setup}; true`);
    await sleep(150);
  }
  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
    await sleep(150);
  }
  // Submits, waits for the download; resolves { output, sent, status }.
  async function convert() {
    const jobsBefore = received.length;
    await browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 120_000) {
      const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
      if (done) {
        done.seen = true;
        assert.equal(received.length, jobsBefore + 1, "exactly one job reached the server");
        return { output: fs.readFileSync(path.join(downloads, done.params.guid)), sent: received.at(-1), status: await status() };
      }
      const state = await status();
      if (state?.kind === "error") throw new Error(`page reported an error: ${state.text}`);
      await sleep(150);
    }
    throw new Error("no download within 120 s");
  }

  it("Image to PDF: a 20 MP photo is sent at 16 MP, smaller, and the PDF holds the reduced photo", async () => {
    await open("/image-to-pdf", `document.getElementById("pageSize").value = "fit"; document.getElementById("margin").value = "none"`);
    await choose("big.jpg");
    const { output, sent, status: done } = await convert();
    const [file] = sent;
    const meta = await sharp(file.bytes).metadata();
    assert.equal(file.name, "big.jpg", "same file name");
    assert.equal(meta.format, "jpeg", "still a JPEG");
    assert.deepEqual([meta.width, meta.height], [4472, 3577], "reduced to 16 MP, same aspect ratio");
    assert.ok(meta.width * meta.height <= 16_000_000);
    assert.ok(file.bytes.length < original("big.jpg").length, `request body smaller: ${file.bytes.length} < ${original("big.jpg").length} bytes`);
    assert.ok(isRed(await regionColor(file.bytes, { left: 10, top: 10, size: 100 })), "the photo content is kept (red corner)");
    const pdf = await PDFDocument.load(output);
    assert.equal(pdf.getPageCount(), 1);
    const { width, height } = pdf.getPage(0).getSize();
    assert.deepEqual([Math.round(width), Math.round(height)], [4472, 3577], "the PDF page is the reduced photo's size");
    assert.equal(done.kind, "success");
    assert.match(done.text, /This photo was over 16 megapixels, so it was reduced in your browser before upload: big\.jpg 5000 × 4000 → 4472 × 3577 px \(20\.0 → 16\.0 megapixels\)\./);
    const notice = await browser.evaluate(`document.querySelector(".qc-result-notice").textContent`);
    assert.match(notice, /reduced in your browser before upload: big\.jpg 5000 × 4000 → 4472 × 3577 px/, "the result panel says it too");
    // The selection still shows the original file.
    const listed = await browser.evaluate(`[document.querySelector(".qc-files .qc-file-meta")?.textContent || "", QCTools.formatBytes(${original("big.jpg").length})]`);
    assert.ok(listed[0].includes(listed[1]), `the list still shows the original's size (${listed[1]}): ${listed[0]}`);
  });

  it("Image to PDF: a small photo is sent unchanged, byte for byte, with no note", async () => {
    await open("/image-to-pdf");
    await choose("small.jpg");
    const { sent, status: done } = await convert();
    assert.equal(sha(sent[0].bytes), sha(original("small.jpg")), "identical bytes");
    assert.doesNotMatch(done.text, /megapixels/);
  });

  it("several photos: only the large one is reduced, the order is kept, the note names it", async () => {
    await open("/image-to-pdf");
    await choose("small.jpg", "big.jpg");
    const { output, sent, status: done } = await convert();
    assert.deepEqual(sent.map(f => f.name), ["small.jpg", "big.jpg"]);
    assert.equal(sha(sent[0].bytes), sha(original("small.jpg")), "the small one is untouched");
    const meta = await sharp(sent[1].bytes).metadata();
    assert.deepEqual([meta.width, meta.height], [4472, 3577]);
    assert.equal((await PDFDocument.load(output)).getPageCount(), 2);
    assert.match(done.text, /This photo was over 16 megapixels.*big\.jpg 5000 × 4000 → 4472 × 3577 px/);
    assert.doesNotMatch(done.text, /small\.jpg/);
  });

  it("EXIF orientation: a rotated photo arrives upright, with no rotation tag", async () => {
    await open("/image-to-pdf");
    await choose("rotated.jpg");
    const { sent, status: done } = await convert();
    const meta = await sharp(sent[0].bytes).metadata();
    assert.deepEqual([meta.width, meta.height], [3577, 4472], "portrait, as the photo is shown");
    assert.ok(!meta.orientation || meta.orientation === 1, `no rotation tag (orientation ${meta.orientation})`);
    // Shown upright, the red block is in the top-right corner.
    assert.ok(isRed(await regionColor(sent[0].bytes, { left: 3577 - 110, top: 10, size: 100 })), "red block top-right");
    assert.ok(!isRed(await regionColor(sent[0].bytes, { left: 10, top: 10, size: 100 })), "not top-left");
    assert.match(done.text, /rotated\.jpg 4000 × 5000 → 3577 × 4472 px \(20\.0 → 16\.0 megapixels\)/);
  });

  it("fallback: if the browser cannot decode the photo, the original is sent unchanged", async () => {
    await open("/image-to-pdf", `window.createImageBitmap = () => Promise.reject(new Error("decode failed (test)"))`);
    await choose("big.jpg");
    const { output, sent, status: done } = await convert();
    assert.equal(sha(sent[0].bytes), sha(original("big.jpg")), "identical bytes");
    assert.doesNotMatch(done.text, /megapixels/, "no claim of a reduction");
    const { width, height } = (await PDFDocument.load(output)).getPage(0).getSize();
    assert.ok(width > 0 && height > 0, "the PDF is still made from the original");
  });

  it("fallback: on a device reporting under 2 GB of memory, the original is sent unchanged", async () => {
    await open("/image-to-pdf", `Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 1, configurable: true })`);
    assert.equal(await browser.evaluate("navigator.deviceMemory"), 1);
    await choose("big.jpg");
    const { sent, status: done } = await convert();
    assert.equal(sha(sent[0].bytes), sha(original("big.jpg")), "identical bytes");
    assert.doesNotMatch(done.text, /megapixels/);
  });

  it("Compress Image: a 20 MP photo is sent at 16 MP and the compressed output is that photo", async () => {
    await open("/compress-image");
    await choose("big.jpg");
    const { output, sent, status: done } = await convert();
    const inMeta = await sharp(sent[0].bytes).metadata();
    assert.deepEqual([inMeta.width, inMeta.height], [4472, 3577]);
    assert.ok(sent[0].bytes.length < original("big.jpg").length, "request body smaller");
    const outMeta = await sharp(output).metadata();
    assert.equal(outMeta.format, "jpeg");
    assert.deepEqual([outMeta.width, outMeta.height], [4472, 3577], "the output has the reduced size");
    assert.ok(isRed(await regionColor(output, { left: 10, top: 10, size: 100 })));
    assert.match(done.text, /big\.jpg 5000 × 4000 → 4472 × 3577 px \(20\.0 → 16\.0 megapixels\)/);
  });

  it("Compress Image: a small photo is sent byte for byte", async () => {
    await open("/compress-image");
    await choose("small.jpg");
    const { sent, status: done } = await convert();
    assert.equal(sha(sent[0].bytes), sha(original("small.jpg")));
    assert.doesNotMatch(done.text, /megapixels/);
  });

  // Stage 4.8: the homepage quick convert (also Image to PDF) uses it too, and states the
  // rule in its upload note instead of an "At a glance" panel.
  it("both pages state the rule in 'At a glance', and no other tool page loads the downscaler", () => {
    const pages = path.join(__dirname, "..", "public", "pages");
    for (const name of fs.readdirSync(pages).filter(n => n.endsWith(".html"))) {
      const html = fs.readFileSync(path.join(pages, name), "utf8");
      const loads = html.includes("/js/core/imageDownscale.js");
      const states = html.includes("<dt>Large photos</dt><dd>Over 16 megapixels: reduced to 16 megapixels in your browser before upload. You are told when this happens.</dd>");
      // jpg-to-pdf.html (Stage 5.6) is the Image to PDF tool on its own page, with the same rule.
      const expected = name === "image-to-pdf.html" || name === "compress-image.html" || name === "jpg-to-pdf.html";
      if (name === "index.html") {
        assert.equal(loads, true, "index.html: loads the downscaler (Stage 4.8)");
        assert.ok(html.includes("Photos over 16 megapixels are reduced to 16 megapixels in your browser first."), "index.html: states the rule");
        continue;
      }
      assert.equal(loads, expected, `${name}: loads the downscaler`);
      assert.equal(states, expected, `${name}: states the rule`);
    }
  });
});
