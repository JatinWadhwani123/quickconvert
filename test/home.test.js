// Homepage regressions (Phase 2.5 R-04 quick image→PDF, R-06 FAQ accordion).
//  1. Static checks of the markup and scripts (no inline JS, CSP-compatible).
//  2. The /convert endpoint the drop zone uses, with JPG + transparent PNG.
//  3. A real headless browser (Edge/Chrome over CDP, skipped when none is
//     installed): drag-and-drop of several images → downloaded PDF, errors, and
//     every FAQ item opening and closing, with no CSP violations.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const helpers = require("./helpers");
const sharp = require("sharp");
const { PDFDocument, PDFName, PDFRawStream } = require("pdf-lib");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "public/pages/index.html"), "utf8");
const homeJs = fs.readFileSync(path.join(ROOT, "public/js/pages/home.js"), "utf8");

let fakeDb;
let base;
let close;
before(async () => {
  fakeDb = helpers.installFakeDb();
  ({ base, close } = await helpers.startServer());
});
after(async () => {
  await close();
  fakeDb.restore();
  await require("../services/jobPool").getPool().close();
});

const transparentPng = () => sharp({ create: { width: 64, height: 48, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.3 } } }).png().toBuffer();
const photoJpg = () => sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 20, g: 120, b: 200 } } }).jpeg().toBuffer();

async function imagesWithSoftMask(pdfBytes) {
  const doc = await PDFDocument.load(pdfBytes);
  let images = 0;
  let masked = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    if (object.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    if (object.dict.get(PDFName.of("SMask"))) masked += 1; else images += 1;
  }
  return { pages: doc.getPageCount(), masked };
}

describe("homepage markup", () => {
  it("has no inline scripts and loads the shared tool client and home.js", () => {
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
      // No exceptions any more: the Google Analytics bootstrap is /js/core/analytics.js.
      .filter(([, attrs, body]) => !/\bsrc=/.test(attrs) && !/application\/ld\+json/.test(attrs) && body.trim());
    assert.deepEqual(inline.map(m => m[0].slice(0, 60)), [], "no page logic in inline scripts");
    assert.match(html, /<script defer src="\/js\/core\/toolClient\.js[^"]*"><\/script>/);
    assert.match(html, /<script defer src="\/js\/pages\/home\.js[^"]*"><\/script>/);
    assert.doesNotMatch(html, /\son[a-z]+=/i, "no inline event handlers");
    assert.doesNotMatch(homeJs, /jspdf/i, "no dependency on the removed jsPDF");
  });

  it("wires every FAQ question to its answer for assistive technology", () => {
    const questions = [...html.matchAll(/<button[^>]*class="faq-question"[^>]*>/g)].map(m => m[0]);
    assert.ok(questions.length >= 4);
    for (const button of questions) {
      assert.match(button, /aria-expanded="false"/);
      const controls = button.match(/aria-controls="([^"]+)"/)[1];
      assert.match(html, new RegExp(`id="${controls}"`));
    }
  });

  it("the quick-upload input accepts JPG, PNG and WebP and allows several files", () => {
    const input = html.match(/<input[^>]*id="quickUploadInput"[^>]*>/)[0];
    assert.match(input, /multiple/);
    for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) assert.ok(input.includes(ext), ext);
  });
});

describe("homepage converter endpoint (/convert)", () => {
  it("turns a JPG and a transparent PNG into a 2-page PDF, keeping the PNG's transparency", async () => {
    const res = await helpers.upload(base, "/convert", [
      { name: "photo.jpg", type: "image/jpeg", data: await photoJpg() },
      { name: "logo.png", type: "image/png", data: await transparentPng() }
    ], {}, { field: "files" });
    assert.equal(res.status, 200, res.body.toString().slice(0, 200));
    assert.equal(res.type, "application/pdf");
    assert.equal(res.body.subarray(0, 5).toString(), "%PDF-");
    const info = await imagesWithSoftMask(res.body);
    assert.equal(info.pages, 2);
    assert.equal(info.masked, 1, "the PNG keeps its alpha channel as a soft mask");
  });

  it("rejects a non-image with a clear error", async () => {
    const res = await helpers.upload(base, "/convert", [{ name: "notes.png", type: "image/png", data: Buffer.from("not an image") }], {}, { field: "files" });
    assert.equal(res.status, 400);
    assert.ok(res.json.error.message);
  });
});

// ------------------------------------------------------------- browser check
// The shared driver (test/browser.js): its close() ends the whole browser process
// tree, waits for it to exit and only then removes the temporary profile.
const { findBrowser, launchBrowser, sleep } = require("./browser");

const browserPath = findBrowser();

describe("homepage in a real browser", { skip: browserPath ? false : "no Edge/Chrome found (set QC_BROWSER)" }, () => {
  let browser;
  let events = [];

  const send = (method, params = {}) => browser.send(method, params);
  const evaluate = expression => browser.evaluate(expression);
  async function waitFor(expression, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(expression)) return true;
      await sleep(100);
    }
    const state = await evaluate(`document.getElementById("quickUploadTitle")?.textContent + " | " + document.getElementById("quickUploadText")?.textContent`);
    throw new Error(`timed out waiting for ${expression} (drop zone: ${state})`);
  }

  before(async () => {
    // The page is served from the test server's random port; allow that origin the
    // way production allows SITE_URL (state-changing requests check Origin).
    require("../config/env").corsOrigins.push(base);
    browser = await launchBrowser(); // Runtime, Log, Page and Network events enabled
    events = browser.events;
    await send("Page.navigate", { url: `${base}/` });
    await waitFor("document.readyState === 'complete' && Boolean(window.QCTools && window.QCTools.send)");
    // Capture downloads instead of saving them.
    await evaluate(`window.__downloads = []; window.QCTools.download = (blob, name) => { window.__downloads.push({ blob, name }); }; true`);
  });

  after(async () => {
    if (!browser) return; // never launched (before() failed and reported why)
    const closed = await browser.close();
    assert.ok(closed.exited, "the browser process exited before its profile was touched");
    assert.ok(closed.profileRemoved, `the temporary browser profile was removed${closed.error ? ` (${closed.error})` : ""}`);
  });

  it("loads without CSP violations or script errors", () => {
    const problems = events.filter(e =>
      e.method === "Runtime.exceptionThrown" ||
      (e.method === "Log.entryAdded" && e.params.entry.level === "error" && /Content Security Policy|Refused/i.test(e.params.entry.text)));
    assert.deepEqual(problems.map(p => JSON.stringify(p.params).slice(0, 200)), []);
  });

  it("opens and closes every FAQ item, one at a time", async () => {
    const result = await evaluate(`(() => {
      const items = [...document.querySelectorAll(".faq-item")];
      const state = () => items.map(item => [item.classList.contains("active"), item.querySelector(".faq-question").getAttribute("aria-expanded")]);
      const log = [];
      items.forEach((item, index) => {
        item.querySelector(".faq-question").click();
        const answer = item.querySelector(".faq-answer");
        log.push({ index, afterOpen: state(), visibleHeight: answer.getBoundingClientRect().height >= 0 });
      });
      const last = items[items.length - 1];
      last.querySelector(".faq-question").click();
      log.push({ closed: state() });
      return { count: items.length, log };
    })()`);
    assert.ok(result.count >= 4);
    result.log.slice(0, result.count).forEach(({ index, afterOpen }) => {
      afterOpen.forEach(([active, expanded], i) => {
        assert.equal(active, i === index, `item ${i} after clicking ${index}`);
        assert.equal(expanded, String(i === index));
      });
    });
    assert.ok(result.log[result.count].closed.every(([active, expanded]) => !active && expanded === "false"), "clicking again closes it");
  });

  it("FAQ answers become visible when opened", async () => {
    await evaluate(`document.querySelector(".faq-item .faq-question").click(); true`);
    await sleep(600); // allow the CSS transition
    const height = await evaluate(`document.querySelector(".faq-item.active .faq-answer").getBoundingClientRect().height`);
    assert.ok(height > 10, `answer height ${height}`);
  });

  async function dropFiles(filesExpression) {
    await evaluate(`(async () => {
      const files = await (${filesExpression});
      const data = new DataTransfer();
      files.forEach(file => data.items.add(file));
      const zone = document.getElementById("quickUploadDrop");
      zone.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
      zone.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
      return true;
    })()`);
  }

  // Builds images in the page: a transparent PNG and a JPEG (both via canvas).
  const makeImages = `(async () => {
    const make = async (type, name, alpha) => {
      const canvas = document.createElement("canvas");
      canvas.width = 120; canvas.height = 90;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = alpha ? "rgba(255,0,0,0.4)" : "rgb(0,100,200)";
      ctx.fillRect(10, 10, 100, 70);
      const blob = await new Promise(r => canvas.toBlob(r, type, 0.9));
      return new File([blob], name, { type });
    };
    return [await make("image/png", "clear.png", true), await make("image/jpeg", "photo.jpg", false), await make("image/png", "second.png", true)];
  })()`;

  it("drag and drop of several images downloads a real PDF", async () => {
    await dropFiles(makeImages);
    await waitFor("window.__downloads.length === 1");
    const download = await evaluate(`(async () => {
      const { blob, name } = window.__downloads[0];
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = ""; bytes.forEach(b => { binary += String.fromCharCode(b); });
      return { name, type: blob.type, base64: btoa(binary), title: document.getElementById("quickUploadTitle").textContent };
    })()`);
    assert.match(download.name, /\.pdf$/);
    assert.equal(download.title, "PDF downloaded");
    const pdf = Buffer.from(download.base64, "base64");
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    const info = await imagesWithSoftMask(pdf);
    assert.equal(info.pages, 3);
    assert.equal(info.masked, 2, "both PNGs keep transparency");
  });

  it("explains unsupported files instead of failing silently", async () => {
    await dropFiles(`Promise.resolve([new File(["hello"], "notes.txt", { type: "text/plain" })])`);
    await waitFor(`document.getElementById("quickUploadTitle").textContent === "Only images are supported"`);
    await dropFiles(`Promise.resolve([new File(["not really"], "fake.png", { type: "image/png" })])`);
    await waitFor(`document.getElementById("quickUploadTitle").textContent === "Conversion failed"`);
    const detail = await evaluate(`document.getElementById("quickUploadText").textContent`);
    assert.ok(detail.length > 5, detail);
    assert.equal(await evaluate("window.__downloads.length"), 1, "no download for failures");
  });
});
