// Phase 2.8: every tool page driven in a real headless browser (Edge/Chrome via
// CDP) with real files chosen through the page's own <input type="file">. The
// browser's real download goes to disk (nothing is stubbed), and the saved file
// is checked: format, page count, dimensions and content.
// PDF → JPG / PNG run fully in the browser (pdf.js), so this is their only
// end-to-end conversion test. Skipped when no Chromium-based browser is installed.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { startServer, uploadsLeft, fixtures, readZip } = require("./helpers");
const { launchBrowser, findBrowser, sleep } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47];
const starts = (buffer, magic) => magic.every((byte, i) => buffer[i] === byte);
const pdfPages = async buffer => (await PDFDocument.load(buffer)).getPageCount();

describe("tool pages convert real files in a real browser (downloads saved to disk)", { skip, timeout: 240_000 }, () => {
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
    await write("one-page.pdf", fixtures.textPdf(1));
    await write("three-pages.pdf", fixtures.textPdf(3));
    await write("two-pages.pdf", fixtures.textPdf(2));
    await write("images.pdf", fixtures.imagePdf());
    await write("report.docx", fixtures.docx({ hindi: true, table: true, image: true }));
    await write("photo.jpg", fixtures.jpeg(1600, 1200));
    await write("logo.png", fixtures.transparentPng());
    await write("notes.txt", Buffer.from("plain text, not a PDF"));
    await write("broken.pdf", Buffer.from("%PDF-1.7\n1 0 obj <<>> garbage without xref or trailer\n"));

    browser = await launchBrowser();
    await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
  });

  after(async () => {
    await browser?.close();
    await close?.();
    await require("../services/jobPool").getPool().close();
    for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function open(page) {
    await browser.navigate(`${base}/${page}`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!document.getElementById('fileInput')");
    await sleep(300); // module scripts (pdf.js) attach their handlers
  }

  async function choose(...names) {
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await browser.send("DOM.setFileInputFiles", { nodeId, files: names.map(name => path.join(inputs, name)) });
  }

  const set = (selector, value) => browser.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);

  const submit = () => browser.evaluate(`(() => { document.querySelector("form button[type=submit]").click(); return true; })()`);

  const status = () => browser.evaluate(`(() => {
    const el = [...document.querySelectorAll("[data-kind]")].find(node => !node.hidden && node.textContent.trim());
    return el ? { kind: el.dataset.kind, text: el.textContent.trim() } : null;
  })()`);

  // Waits for the browser to finish writing exactly one new file, then returns it.
  async function nextDownload(timeoutMs = 60_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
      if (done) {
        done.seen = true;
        const begin = browser.events.find(e => e.method === "Browser.downloadWillBegin" && e.params.guid === done.params.guid);
        // "allowAndName": the browser saves each download under its guid.
        return { name: begin?.params.suggestedFilename, data: fs.readFileSync(path.join(downloads, done.params.guid)) };
      }
      const state = await status();
      if (state?.kind === "error") throw new Error(`page reported an error: ${state.text}`);
      await sleep(100);
    }
    throw new Error(`no download within ${timeoutMs} ms (status: ${JSON.stringify(await status())})`);
  }

  async function expectError(pattern) {
    const count = browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;
    await browser.waitFor(`[...document.querySelectorAll("[data-kind=error]")].some(node => !node.hidden && node.textContent.trim())`, 30_000, "error message");
    const state = await status();
    assert.match(state.text, pattern);
    await sleep(500);
    assert.equal(browser.events.filter(e => e.method === "Browser.downloadWillBegin").length, count, "no download on failure");
    return state.text;
  }

  it("PDF → JPG (browser-side pdf.js): one page gives a real JPEG", async () => {
    await open("pdf-to-jpg");
    await choose("one-page.pdf");
    await submit();
    const file = await nextDownload();
    assert.equal(file.name, "one-page-page-1.jpg");
    assert.ok(starts(file.data, JPEG));
    const meta = await sharp(file.data).metadata();
    assert.equal(meta.format, "jpeg");
    // A4 at the default scale 2: 595×842 pt → about 1191×1684 px.
    assert.ok(Math.abs(meta.width - 1191) <= 2 && Math.abs(meta.height - 1684) <= 2, `${meta.width}×${meta.height}`);
    const stats = await sharp(file.data).stats();
    assert.ok(stats.channels[0].min < 100, "rendered text is present (not a blank page)");
  });

  it("PDF → JPG: three pages give a ZIP of three JPEGs", async () => {
    await open("pdf-to-jpg");
    await choose("three-pages.pdf");
    await submit();
    const file = await nextDownload();
    assert.equal(file.name, "three-pages-jpg.zip");
    const entries = readZip(file.data);
    assert.deepEqual(entries.map(e => e.name), ["three-pages-page-1.jpg", "three-pages-page-2.jpg", "three-pages-page-3.jpg"]);
    for (const entry of entries) {
      assert.ok(starts(entry.data, JPEG));
      assert.equal((await sharp(entry.data).metadata()).format, "jpeg");
    }
  });

  it("PDF → PNG: three pages give a ZIP of three PNGs; one page gives a PNG", async () => {
    await open("pdf-to-png");
    await choose("three-pages.pdf");
    await submit();
    const zip = await nextDownload();
    assert.equal(zip.name, "three-pages-png.zip");
    const entries = readZip(zip.data);
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      assert.ok(starts(entry.data, PNG));
      assert.equal((await sharp(entry.data).metadata()).format, "png");
    }

    await open("pdf-to-png");
    await choose("one-page.pdf");
    await submit();
    const single = await nextDownload();
    assert.equal(single.name, "one-page-page-1.png");
    assert.ok(starts(single.data, PNG));
  });

  it("PDF → JPG / PNG refuse a non-PDF and a damaged PDF with a message and no download", async () => {
    await open("pdf-to-jpg");
    await choose("notes.txt");
    await submit();
    await expectError(/pdf/i);

    await open("pdf-to-png");
    await choose("broken.pdf");
    await submit();
    await expectError(/not a valid PDF|damaged|pdf/i);
  });

  it("Compress PDF downloads a valid PDF with the same pages", async () => {
    await open("compress-pdf");
    await choose("images.pdf");
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    const input = fs.readFileSync(path.join(inputs, "images.pdf"));
    assert.equal(await pdfPages(file.data), await pdfPages(input));
  });

  it("Merge PDF downloads one PDF with all pages, in order", async () => {
    await open("merge-pdf");
    await choose("three-pages.pdf", "two-pages.pdf");
    await sleep(200);
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    assert.equal(await pdfPages(file.data), 5);
  });

  it("Split PDF extracts the chosen pages", async () => {
    await open("split-pdf");
    await choose("three-pages.pdf");
    await set("#splitMode", "extract");
    await set("#pageRange", "1,3");
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    assert.equal(await pdfPages(file.data), 2);
  });

  it("PDF → Word downloads a .docx containing the PDF's text", async () => {
    await open("pdf-to-word");
    await choose("three-pages.pdf");
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.docx$/);
    const xml = readZip(file.data).find(e => e.name === "word/document.xml");
    assert.ok(xml, "word/document.xml present");
    assert.match(xml.data.toString("utf8"), /This is body text on page 2/);
  });

  it("Word → PDF downloads a PDF (Hindi, table and image document)", async () => {
    await open("word-to-pdf");
    await choose("report.docx");
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    assert.ok((await pdfPages(file.data)) >= 1);
  });

  it("Image → PDF page: a JPG and a transparent PNG give a two-page PDF", async () => {
    await open("image-to-pdf");
    await choose("photo.jpg", "logo.png");
    await sleep(200);
    await submit();
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    assert.equal(await pdfPages(file.data), 2);
  });

  it("Compress image downloads a smaller valid image", async () => {
    await open("compress-image");
    await choose("photo.jpg");
    await submit();
    const file = await nextDownload();
    const meta = await sharp(file.data).metadata();
    assert.equal(meta.width, 1600);
    assert.ok(file.data.length < fs.statSync(path.join(inputs, "photo.jpg")).size);
  });

  it("Image resizer produces the requested width", async () => {
    await open("image-resizer");
    await choose("photo.jpg");
    await set("#resizeMode", "fit");
    await set("#width", "400");
    await submit();
    const file = await nextDownload();
    const meta = await sharp(file.data).metadata();
    assert.equal(meta.width, 400);
    assert.equal(meta.height, 300);
  });

  it("a server tool shows the server's message for a damaged PDF and downloads nothing", async () => {
    await open("compress-pdf");
    await choose("broken.pdf");
    await submit();
    const text = await expectError(/.+/);
    assert.doesNotMatch(text, /Something went wrong/, "the specific server message is shown");
  });

  it("homepage drop zone: real files through the real download", async () => {
    await browser.navigate(`${base}/`);
    await browser.waitFor("document.readyState === 'complete' && !!window.QCTools");
    await sleep(300);
    const { root } = await browser.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "input[type=file]" });
    assert.ok(nodeId, "the homepage has a file input");
    await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, "photo.jpg"), path.join(inputs, "logo.png")] });
    const file = await nextDownload();
    assert.match(file.name, /\.pdf$/);
    assert.equal(await pdfPages(file.data), 2);
  });

  it("no script or CSP errors, and no temporary files left on the server", async () => {
    assert.deepEqual(browser.problems(), []);
    await sleep(300);
    assert.deepEqual(await uploadsLeft(), []);
  });
});
