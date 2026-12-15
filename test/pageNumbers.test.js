// Phase 4 Stage 4.4c: Add Page Numbers, in the browser with the self-hosted pdf-lib.
// Proof comes from the output PDFs, read with pdf.js (text and its position on the
// visible page, after rotation and crop) and pdf-lib (sizes, boxes, rotation, content
// streams). Checks: "N of M" counting with skip-first + start number + range; every
// position at 0/90/180/270 rotation and on an offset crop box, upright; size and margin
// scale with the page (A5 vs A3); nothing about the page changes except an appended
// number stream; the original text still extracts the same; links/bookmarks/forms and
// metadata kept; refusals; no network requests; keyboard; layout; and that the header
// menus (now with Rotate, Organize and Add Page Numbers) fit and are keyboard-reachable.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const lib = require("pdf-lib");
const { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, StandardFonts, degrees } = lib;

const { startServer, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");
const numbering = require("../public/js/tools/pageNumbers.js");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const A4 = [595, 842];
const NUMBER_TEXT = /^(Page )?\d+( of \d+)?$/;

async function makePdf(specs, prepare = () => {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  specs.forEach((spec, i) => {
    const page = doc.addPage(spec.size || A4);
    page.drawText(`Original text ${i + 1}`, { x: 60, y: (spec.size || A4)[1] / 2, size: 12, font });
    if (spec.rotate) page.setRotation(degrees(spec.rotate));
    if (spec.crop) page.setCropBox(...spec.crop);
  });
  await prepare(doc);
  return Buffer.from(await doc.save());
}

let pdfjs;
// Every text item of every page, positioned on the visible page (top-left origin, as
// shown), with whether it reads upright and its font size.
async function textOf(bytes) {
  pdfjs ||= await import(pathToFileURL(path.join(ROOT, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")).href);
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const view = page.getViewport({ scale: 1 });
      const items = (await page.getTextContent()).items.filter(it => it.str.trim()).map(it => {
        const m = pdfjs.Util.transform(view.transform, it.transform);
        return { str: it.str, left: m[4], right: m[4] + it.width, baseline: m[5], upright: m[0] > 0 && Math.abs(m[1]) < 1e-6,
          size: Math.hypot(it.transform[0], it.transform[1]), raw: it.transform.map(v => Math.round(v * 1000) / 1000) };
      });
      pages.push({ width: view.width, height: view.height, items,
        numbers: items.filter(t => NUMBER_TEXT.test(t.str)), others: items.filter(t => !NUMBER_TEXT.test(t.str)) });
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

// Everything about each page that must not change.
async function pageFacts(bytes) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return doc.getPages().map(page => {
    const contents = page.node.Contents();
    const refs = contents instanceof PDFArray ? contents.asArray().map(r => r.toString()) : [page.node.get(PDFName.of("Contents")).toString()];
    return {
      media: page.getMediaBox(), crop: page.getCropBox(), rotation: page.getRotation().angle,
      ownRotate: page.node.get(PDFName.of("Rotate"))?.toString() ?? null,
      contents: refs,
      bytes: Object.fromEntries(refs.map(ref => {
        const [num, gen] = ref.split(" ").map(Number);
        const stream = doc.context.lookup(lib.PDFRef.of(num, gen));
        return [ref, Buffer.from(stream.getContents()).toString("base64")];
      }))
    };
  });
}

describe("Add Page Numbers (Stage 4.4c)", { timeout: 300_000 }, () => {
  let base;
  let close;

  before(async () => { ({ base, close } = await startServer()); });
  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
  });

  describe("numbering logic (the same code the page runs)", () => {
    it("formats, and N of M: N starts at the start number, M is the last number printed; skipped pages do not count", () => {
      const texts = opts => numbering.plan(6, opts).map(i => `${i.page}:${i.text}`);
      assert.deepEqual(texts({ format: "number", start: 1 }), ["1:1", "2:2", "3:3", "4:4", "5:5", "6:6"]);
      assert.deepEqual(texts({ format: "page", start: 1 }).slice(0, 2), ["1:Page 1", "2:Page 2"]);
      assert.deepEqual(texts({ format: "of", start: 1 }).slice(-1), ["6:6 of 6"]);
      assert.deepEqual(texts({ format: "pageOf", start: 3, skipFirst: true, ranges: numbering.parseRanges("1-5") }),
        ["2:Page 3 of 6", "3:Page 4 of 6", "4:Page 5 of 6", "5:Page 6 of 6"]);
      assert.deepEqual(texts({ format: "of", start: 10, ranges: numbering.parseRanges("2, 4-5") }), ["2:10 of 12", "4:11 of 12", "5:12 of 12"]);
      assert.throws(() => numbering.plan(1, { format: "page", start: 1, skipFirst: true }), /No pages are left to number/);
      assert.throws(() => numbering.plan(3, { format: "page", start: 1, ranges: numbering.parseRanges("4") }), /Page 4 does not exist\. This PDF has 3 pages\./);
      assert.throws(() => numbering.parseRanges("3-1"), /"3-1" goes backwards/);
    });

    it("every position, at 0/90/180/270 rotation and on an offset crop box, lands on the visible page edge, upright", async () => {
      const specs = [{}, { rotate: 90 }, { rotate: 180 }, { rotate: 270 }, { size: [600, 800], crop: [100, 200, 400, 300] }];
      const input = await makePdf(specs);
      for (const position of numbering.POSITIONS) {
        const doc = await PDFDocument.load(input);
        await numbering.addNumbers(lib, doc, { position, format: "page", start: 1, size: "medium" });
        const pages = await textOf(Buffer.from(await doc.save()));
        pages.forEach((page, i) => {
          const where = `${position}, page ${i + 1}`;
          assert.equal(page.numbers.length, 1, where);
          const n = page.numbers[0];
          assert.equal(n.str, `Page ${i + 1}`, where);
          assert.ok(n.upright, `${where}: upright`);
          const scale = Math.min(page.width, page.height) / 595;
          const margin = Math.max(8, 28 * scale);
          const [vertical, horizontal] = position.split("-");
          if (horizontal === "center") assert.ok(Math.abs(n.left + n.right - page.width) < 1, `${where}: centred (${n.left}, ${n.right}, ${page.width})`);
          if (horizontal === "left") assert.ok(Math.abs(n.left - margin) < 1, `${where}: left margin ${n.left}`);
          if (horizontal === "right") assert.ok(Math.abs(page.width - n.right - margin) < 1, `${where}: right margin ${page.width - n.right}`);
          if (vertical === "bottom") assert.ok(Math.abs(page.height - n.baseline - margin) < 1, `${where}: bottom margin ${page.height - n.baseline}`);
          if (vertical === "top") assert.ok(n.baseline > margin && n.baseline < margin + n.size, `${where}: near the top (${n.baseline})`);
          assert.ok(n.left >= 0 && n.right <= page.width && n.baseline >= 0 && n.baseline <= page.height, `${where}: inside the visible page`);
        });
      }
    });

    it("Helvetica refuses characters outside its Latin set (why there is no custom text)", async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      assert.throws(() => font.encodeText("Ωmega"), /WinAnsi cannot encode/);
      for (const format of Object.keys(numbering.FORMATS)) assert.doesNotThrow(() => font.encodeText(numbering.FORMATS[format](12345, 99999)));
    });
  });

  describe("page and registration", () => {
    it("the route, sitemap, homepage card and dashboard link are in place", async () => {
      assert.equal((await fetch(base + "/add-page-numbers")).status, 200);
      const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
      assert.equal((sitemap.match(/<loc>https:\/\/quickconvert\.online\/add-page-numbers<\/loc>/g) || []).length, 1);
      assert.match(await (await fetch(base + "/")).text(), /<a href="\/add-page-numbers" class="qhp-tool" data-tool data-keywords="[^"]*numbers[^"]*">/);
      assert.match(fs.readFileSync(path.join(PUBLIC, "pages", "dashboard.html"), "utf8"), /<li><a href="\/add-page-numbers"><i data-lucide="hash"><\/i> Add Page Numbers<\/a><\/li>/);
    });

    it("has a title, description, canonical link, Open Graph tags and FAQ structured data; US spelling", async () => {
      const html = await (await fetch(base + "/add-page-numbers")).text();
      assert.match(html, /<title>Add Page Numbers to PDF Online Free \| QuickConvert<\/title>/);
      const description = (html.match(/<meta name="description"\s+content="([^"]+)"/) || [])[1] || "";
      assert.ok(description.length >= 70 && description.length <= 160, `description length ${description.length}`);
      assert.match(html, /<link rel="canonical" href="https:\/\/quickconvert\.online\/add-page-numbers">/);
      for (const [property, value] of [["og:title", /Add Page Numbers/], ["og:description", /not uploaded/], ["og:type", /^website$/],
        ["og:url", /^https:\/\/quickconvert\.online\/add-page-numbers$/], ["og:image", /^https:\/\/quickconvert\.online\/images\/share\/quickconvert-share-v1\.png$/]]) {
        assert.match((html.match(new RegExp(`<meta property="${property}" content="([^"]+)">`)) || [])[1] || "", value, property);
      }
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1])).find(d => d["@type"] === "FAQPage");
      assert.ok(faq && faq.mainEntity.length >= 3);
      for (const q of faq.mainEntity) assert.ok(html.includes(q.acceptedAnswer.text.replace(/"/g, "&quot;")) || html.includes(q.acceptedAnswer.text), `answer shown: ${q.name}`);
      const main = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0];
      assert.doesNotMatch(main, /centre|organis|colour/i, "US spelling");
    });

    it("says truthfully what it does and its limits; the script sends nothing and never loads encrypted files", async () => {
      const html = await (await fetch(base + "/add-page-numbers")).text();
      const own = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0].replace(/<a\b[\s\S]*?<\/a>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&quot;/g, "\"");
      for (const text of [/Processed In your browser\. The PDF is not uploaded\./, /drawn in black, without a background/,
        /may overlap anything already printed near that edge, and they can be hard to see on dark pages/,
        /Page size, rotation and the existing content are not changed/, /The numbers are real text/,
        /The first numbered page gets the start number/, /Pages you skip or leave out get no number and are not counted/,
        /Encrypted or password-protected PDFs are refused/]) {
        assert.match(own, text);
      }
      for (const claim of [/compress/i, /OCR/, /never stored/i, /100% (secure|private)/i, /instantly/i, /any (language|alphabet)/i]) assert.doesNotMatch(own, claim);
      const script = fs.readFileSync(path.join(PUBLIC, "js", "tools", "pageNumbers.js"), "utf8");
      assert.doesNotMatch(script, /\bfetch\(|XMLHttpRequest|sendBeacon|\burl:\s*"|QCTools\.init\(/);
      assert.doesNotMatch(script, /ignoreEncryption\s*:/);
      assert.doesNotMatch(script, /setRotation|setCropBox|setMediaBox|setSize|removePage|insertPage/, "the script never changes a page's rotation, boxes or order");
      assert.match(html, /<script src="\/js\/core\/pdfLibLoader\.js\?v=1"><\/script>\s*<script src="\/js\/tools\/pageNumbers\.js\?v=2"><\/script>/);
    });
  });

  describe("in a real browser", { skip }, () => {
    let browser;
    let inputs;
    let downloads;

    before(async () => {
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-numbers-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-numbers-downloads-"));
      const write = (name, data) => fs.writeFileSync(path.join(inputs, name), data);
      write("six.pdf", await makePdf(Array.from({ length: 6 }, () => ({}))));
      write("rotated.pdf", await makePdf([{}, { rotate: 90 }, { rotate: 180 }, { rotate: 270 }]));
      write("cropped.pdf", await makePdf([{ size: [600, 800], crop: [100, 200, 400, 300] }]));
      write("sizes.pdf", await makePdf([{ size: [420, 595] }, { size: [842, 1191] }]));
      write("rich.pdf", await makePdf([{}, {}], async doc => {
        doc.setTitle("Rich title");
        doc.setAuthor("Rich author");
        const ctx = doc.context;
        const [p1, p2] = doc.getPages();
        p1.node.addAnnot(ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 50, 20], Dest: [p2.ref, "Fit"] })));
        const outlines = ctx.nextRef(), item = ctx.nextRef();
        ctx.assign(item, ctx.obj({ Title: PDFString.of("Second"), Parent: outlines, Dest: [p2.ref, "Fit"] }));
        ctx.assign(outlines, ctx.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }));
        doc.catalog.set(PDFName.of("Outlines"), outlines);
        const field = doc.getForm().createTextField("name");
        field.setText("Ada");
        field.addToPage(p1, { x: 60, y: 600, width: 100, height: 20, font: await doc.embedFont(StandardFonts.Helvetica) });
      }));
      write("encrypted.pdf", await makePdf([{}], pdf => {
        pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: "Standard", V: 1, R: 2, O: "x", U: "y", P: -4 }));
      }));
      write("damaged.pdf", Buffer.from("This is not a PDF file."));
      write("long.pdf", await makePdf(Array.from({ length: 301 }, () => ({ size: [50, 50] }))));
      browser = await launchBrowser();
      await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    });

    after(async () => {
      await browser?.close();
      for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    async function open(width = 1280, route = "/add-page-numbers") {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!document.getElementById('siteHeader')");
      if (route === "/add-page-numbers") await browser.waitFor("!!window.QCTools && !!window.QCPdfLib && !!document.getElementById('numberPreview').textContent");
      await sleep(150);
    }
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const preview = () => browser.evaluate(`document.getElementById("numberPreview").textContent`);
    async function choose(name, refused = false) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, name)] });
      if (refused) await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "error"`, 15_000, "refusal");
      else await browser.waitFor(`/pages? found\\./.test(document.querySelector(".qc-tool-status")?.textContent || "")`, 15_000, "PDF read");
    }
    const set = (id, value) => browser.evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
    const mark = () => browser.events.length;
    const requestsSince = from => browser.events.slice(from)
      .filter(e => e.method === "Network.requestWillBeSent" && !/^(blob|data):/.test(e.params.request.url))
      .map(e => `${e.params.request.method} ${e.params.request.url}`);
    async function nextDownload(timeoutMs = 30_000) {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        const done = browser.events.find(e => e.method === "Browser.downloadProgress" && e.params.state === "completed" && !e.seen);
        if (done) {
          done.seen = true;
          const begin = browser.events.find(e => e.method === "Browser.downloadWillBegin" && e.params.guid === done.params.guid);
          return { name: begin?.params.suggestedFilename, bytes: fs.readFileSync(path.join(downloads, done.params.guid)) };
        }
        const state = await status();
        if (state?.kind === "error") throw new Error(`page reported an error: ${state.text}`);
        await sleep(100);
      }
      throw new Error(`no download within ${timeoutMs} ms`);
    }
    async function number(file, settings = {}) {
      await open();
      await choose(file);
      for (const [id, value] of Object.entries(settings)) await set(id, value);
      const from = mark();
      await submit();
      const out = await nextDownload();
      return { ...out, requests: requestsSince(from) };
    }

    it("shows a live preview of N of M before and after a PDF is chosen", async () => {
      await open();
      assert.equal(await preview(), "Preview: “Page 3 of 12” (example for a 12-page PDF).");
      await set("numberFormat", "of");
      await set("startNumber", "5");
      assert.equal(await preview(), "Preview: “7 of 16” (example for a 12-page PDF).");
      await set("startNumber", "0");
      assert.equal(await preview(), "Enter a start number from 1 to 99999.");
    });

    it("N of M with skip-first + start number + range: pages 2-5 read Page 3 of 6 … Page 6 of 6; pages 1 and 6 get none; nothing else changes", async () => {
      await open();
      await choose("six.pdf");
      await set("numberPages", "range");
      await set("pageRange", "1-5");
      await set("skipFirst", "skip");
      await set("startNumber", "3");
      assert.equal(await preview(), "Preview: “Page 3 of 6” on page 2; 4 pages get a number, ending with “Page 6 of 6”.");
      const from = mark();
      await submit();
      const out = await nextDownload();
      assert.equal(out.name, "six-numbered.pdf");
      assert.deepEqual(requestsSince(from), [], "no request while numbering (no POST, nothing leaves the machine)");
      const input = fs.readFileSync(path.join(inputs, "six.pdf"));
      const pages = await textOf(out.bytes);
      assert.deepEqual(pages.map(p => p.numbers.map(n => n.str)), [[], ["Page 3 of 6"], ["Page 4 of 6"], ["Page 5 of 6"], ["Page 6 of 6"], []]);
      // The original text extracts exactly as before (same strings at the same positions).
      const before = await textOf(input);
      assert.deepEqual(pages.map(p => p.others.map(t => [t.str, t.raw])), before.map(p => p.items.map(t => [t.str, t.raw])));
      // Page count, sizes, boxes, rotation and the original content streams are unchanged;
      // numbered pages only gain streams after them (pdf-lib's save/restore pair + the number).
      const [a, b] = [await pageFacts(input), await pageFacts(out.bytes)];
      assert.equal(b.length, a.length);
      a.forEach((page, i) => {
        assert.deepEqual([b[i].media, b[i].crop, b[i].rotation, b[i].ownRotate], [page.media, page.crop, page.rotation, page.ownRotate], `page ${i + 1}: size, boxes, rotation`);
        const kept = b[i].contents.filter(ref => page.contents.includes(ref));
        assert.deepEqual(kept, page.contents, `page ${i + 1}: original content streams present, in order`);
        for (const ref of page.contents) assert.equal(b[i].bytes[ref], page.bytes[ref], `page ${i + 1}: stream ${ref} unchanged`);
        const added = b[i].contents.length - page.contents.length;
        assert.equal(added, [1, 2, 3, 4].includes(i) ? 3 : 0, `page ${i + 1}: streams added`);
      });
      const facts = await browser.evaluate(`[...document.querySelectorAll(".qc-result-facts li")].map(li => li.textContent)`);
      assert.deepEqual(facts.slice(-1), ["4 of 6 pages numbered, “Page 3 of 6” to “Page 6 of 6” — in your browser; nothing was uploaded"]);
    });

    it("rotated pages: numbers sit at the visible bottom center and read upright; top right also works", async () => {
      for (const position of ["bottom-center", "top-right"]) {
        const out = await number("rotated.pdf", { position });
        const pages = await textOf(out.bytes);
        pages.forEach((page, i) => {
          const n = page.numbers[0];
          assert.equal(n.str, `Page ${i + 1} of 4`);
          assert.ok(n.upright, `${position} p${i + 1} upright`);
          if (position === "bottom-center") {
            assert.ok(Math.abs(n.left + n.right - page.width) < 1, `p${i + 1} centered`);
            assert.ok(page.height - n.baseline < 40, `p${i + 1} at the visible bottom`);
          } else {
            assert.ok(page.width - n.right < 40 && n.baseline < 50, `p${i + 1} at the visible top right`);
          }
        });
        assert.deepEqual((await pageFacts(out.bytes)).map(p => p.rotation), [0, 90, 180, 270], "rotation unchanged");
      }
    });

    it("an offset crop box: the number is inside the visible area", async () => {
      const out = await number("cropped.pdf");
      const [page] = await textOf(out.bytes);
      assert.deepEqual([page.width, page.height], [400, 300]);
      const n = page.numbers[0];
      assert.ok(n.left > 0 && n.right < 400 && n.baseline > 0 && n.baseline < 300 && Math.abs(n.left + n.right - 400) < 1, JSON.stringify(n));
      assert.deepEqual((await pageFacts(out.bytes))[0].crop, { x: 100, y: 200, width: 400, height: 300 });
    });

    it("size and margin scale with the page: A3's number is twice A5's", async () => {
      const out = await number("sizes.pdf", { numberSize: "large" });
      const [a5, a3] = await textOf(out.bytes);
      const ratio = a3.numbers[0].size / a5.numbers[0].size;
      assert.ok(Math.abs(ratio - 842 / 420) < 0.02, `font size ratio ${ratio}`);
      const gap = p => p.height - p.numbers[0].baseline;
      assert.ok(Math.abs(gap(a3) / gap(a5) - 842 / 420) < 0.05, `margin ratio ${gap(a3) / gap(a5)}`);
      assert.ok(a5.numbers[0].size >= 9 && a3.numbers[0].size <= 48, `sizes ${a5.numbers[0].size}, ${a3.numbers[0].size}`);
    });

    it("keeps links, bookmarks, form fields, title and author", async () => {
      const out = await number("rich.pdf");
      const doc = await PDFDocument.load(out.bytes, { updateMetadata: false });
      const [p1, p2] = doc.getPages();
      const link = doc.context.lookup(p1.node.Annots().get(0), PDFDict);
      assert.equal(link.lookup(PDFName.of("Dest")).get(0).toString(), p2.ref.toString(), "the link still goes to page 2");
      const bookmark = doc.catalog.lookup(PDFName.of("Outlines")).lookup(PDFName.of("First"));
      assert.equal(bookmark.lookup(PDFName.of("Dest")).get(0).toString(), p2.ref.toString());
      assert.deepEqual(doc.getForm().getFields().map(f => [f.getName(), f.getText()]), [["name", "Ada"]]);
      assert.deepEqual([doc.getTitle(), doc.getAuthor()], ["Rich title", "Rich author"]);
    });

    it("refuses an encrypted PDF, a damaged file and a PDF over 300 pages, and an empty selection", async () => {
      for (const [file, message] of [
        ["encrypted.pdf", "This PDF is encrypted or password-protected. Remove the protection and try again."],
        ["damaged.pdf", "This file is not a valid PDF or is damaged."],
        ["long.pdf", "This PDF has 301 pages. Number up to 300 pages at a time (use Split PDF first)."]
      ]) {
        await open();
        await choose(file, true);
        assert.deepEqual(await status(), { kind: "error", text: message });
        const before = browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;
        await submit();
        await sleep(200);
        assert.deepEqual(await status(), { kind: "error", text: message });
        assert.equal(browser.events.filter(e => e.method === "Browser.downloadWillBegin").length, before);
      }
      await open();
      await choose("six.pdf");
      await set("numberPages", "range");
      await set("pageRange", "9");
      await submit();
      assert.deepEqual(await status(), { kind: "error", text: "Page 9 does not exist. This PDF has 6 pages." });
    });

    it("works from the keyboard with visible focus rings; the range field appears only for Selected pages", async () => {
      await open();
      await choose("six.pdf");
      // Start on the file input and move only with Tab, so every stop is keyboard focus.
      await browser.evaluate(`document.getElementById("fileInput").focus(), true`);
      const tab = async () => { for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }); await sleep(50); };
      const seen = [];
      for (let i = 0; i < 8; i += 1) {
        await tab();
        seen.push(await browser.evaluate(`(() => { const a = document.activeElement; const s = getComputedStyle(a); return (a.id || a.textContent.trim()) + (a.matches(":focus-visible") && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 ? "" : " (no ring)"); })()`));
      }
      assert.deepEqual(seen, ["✕", "position", "numberFormat", "startNumber", "numberSize", "numberPages", "skipFirst", "Add page numbers"], "the hidden range field is skipped");
      await set("numberPages", "range");
      assert.equal(await browser.evaluate(`!!document.querySelector("[data-number-range]").getClientRects().length`), true);
      const live = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live")]; })()`);
      assert.deepEqual(live, ["status", "polite"]);
    });

    for (const width of [360, 1280]) {
      it(`at ${width}px the options fit without horizontal overflow`, async () => {
        await open(width);
        await choose("six.pdf");
        await set("numberPages", "range");
        const m = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const out = [];
          for (const el of document.querySelectorAll("#convertForm select, #convertForm input:not([type=file]), #convertForm button, #numberPreview")) {
            const r = el.getBoundingClientRect();
            if (r.width && (r.left < card.left - 0.5 || r.right > card.right + 0.5)) out.push(el.id || el.textContent.trim());
          }
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, problems: out };
        })()`);
        assert.equal(m.overflow, 0);
        assert.deepEqual(m.problems, []);
      });
    }

    // The Organize menu now holds five tools. At each width every entry must be visible
    // inside the window and reachable with the keyboard alone.
    for (const width of [360, 768, 1280]) {
      it(`at ${width}px the header's Organize menu fits and every entry is reachable by keyboard`, async () => {
        await open(width, "/");
        const press = async key => {
          const codes = { Tab: 9, Enter: 13 };
          for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: codes[key], ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}) });
          await sleep(80);
        };
        const mobile = await browser.evaluate(`getComputedStyle(document.getElementById("mobileMenuBtn")).display !== "none"`);
        if (mobile) {
          await browser.evaluate(`document.getElementById("mobileMenuBtn").focus(), true`);
          await press("Enter");
          await browser.waitFor(`document.getElementById("siteMenu").classList.contains("is-open")`, 5000, "mobile menu open");
        }
        await browser.evaluate(`document.querySelector('[aria-controls="qchOrganize"]').focus(), true`);
        await press("Enter");
        await browser.waitFor(`!document.getElementById("qchOrganize").hidden`, 5000, "Organize menu open");
        const reached = [];
        for (let i = 0; i < 8; i += 1) {
          await press("Tab");
          const href = await browser.evaluate(`document.activeElement.closest("#qchOrganize") ? document.activeElement.getAttribute("href") : null`);
          if (!href) break;
          await browser.evaluate(`document.activeElement.scrollIntoView({ block: "nearest" }), true`);
          const box = await browser.evaluate(`(() => { const r = document.activeElement.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: r.height, w: innerWidth, vh: innerHeight }; })()`);
          assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.vh, `@${width} ${href} inside the window ${JSON.stringify(box)}`);
          assert.ok(box.h >= 44, `@${width} ${href} is ${box.h}px tall`);
          reached.push(href);
        }
        assert.deepEqual(reached, ["/merge-pdf", "/split-pdf", "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark"], `@${width}`);
        assert.equal(await browser.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, `@${width}: no horizontal overflow`);
      });
    }

    it("no page errors, console errors or CSP violations; only analytics/ads requests were blocked", () => {
      assert.deepEqual(browser.problems(), []);
      const unexpected = browser.blocked.filter(url => !/googletagmanager\.com|google-analytics\.com|googlesyndication\.com|doubleclick\.net/.test(url));
      assert.deepEqual(unexpected, []);
      assert.ok(browser.blocked.every(url => !isLocal(url)));
    });
  });
});
