// Phase 4 Stage 4.4d: Add Watermark, in the browser with the self-hosted pdf-lib.
// Proof comes from the output PDFs: pdf.js gives each text item's position and direction on the
// visible page (after rotation and crop); pdf-lib gives sizes, boxes, rotation, content streams,
// opacity (ExtGState /ca), color and font. Checks: Latin-only text with a clear refusal listing
// each bad character once (invisible ones by name); the angle as the reader sees it, the centre
// and the fit inside the page at every angle/position on 0/90/180/270 rotated pages and an offset
// crop box; the longest text ("W" x 60) still fits on A5 landscape at every angle; the copied
// placement function gives the same output coordinates as pageNumbers.js; nothing about a page
// changes except an appended stream; links/bookmarks/forms/metadata kept; refusals; no network
// requests; keyboard; layout; and the header's Organize menu (now six entries) fits.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { pathToFileURL } = require("url");
const lib = require("pdf-lib");
const { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, PDFRef, PDFRawStream, StandardFonts, degrees } = lib;

const { startServer, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");
const watermark = require("../public/js/tools/watermark.js");
const numbering = require("../public/js/tools/pageNumbers.js");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const A4 = [595, 842];
const A5_LANDSCAPE = [595, 420];
const CAP = 0.718; // Helvetica cap height per point (pdf-lib heightAtSize without descender)
const PAGES = [
  ["0°", {}], ["90°", { rotate: 90 }], ["180°", { rotate: 180 }], ["270°", { rotate: 270 }],
  ["offset crop", { size: [600, 800], crop: [100, 200, 400, 300] }]
];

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
const helvetica = async () => (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
const encoderOf = font => ch => { try { font.encodeText(ch); return true; } catch { return false; } };

let pdfjs;
// Every text item, on the visible page (top-left origin, y down): start point, unit direction
// along the text (d) and "up" (n), width, size, and the angle the reader sees (counter-clockwise).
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
        const size = Math.hypot(m[0], m[1]);
        const d = [m[0] / size, m[1] / size];
        const n = [m[2] / Math.hypot(m[2], m[3]), m[3] / Math.hypot(m[2], m[3])];
        return { str: it.str, x: m[4], y: m[5], d, n, size, width: it.width, angle: Math.atan2(-d[1], d[0]) * 180 / Math.PI, raw: it.transform.map(v => Math.round(v * 1000) / 1000) };
      });
      pages.push({ width: view.width, height: view.height, items });
    }
    return pages;
  } finally {
    await task.destroy();
  }
}
// The four corners and the centre of a text item's glyph box (baseline to cap height).
function boxOf(t) {
  const h = CAP * t.size;
  const at = (a, b) => [t.x + t.d[0] * a + t.n[0] * b, t.y + t.d[1] * a + t.n[1] * b]; // n points up on screen
  const corners = [at(0, 0), at(t.width, 0), at(0, h), at(t.width, h)];
  return { corners, centre: at(t.width / 2, h / 2) };
}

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
        return [ref, Buffer.from(doc.context.lookup(PDFRef.of(num, gen)).getContents()).toString("base64")];
      }))
    };
  });
}
// The opacity (ca), fill colour (rg) and font (BaseFont) used by the last content stream of a page.
function drawingOf(doc, page) {
  const contents = page.node.Contents();
  const last = doc.context.lookup(contents.get(contents.size() - 1));
  let ops = Buffer.from(last.getContents());
  if (last instanceof PDFRawStream && last.dict.get(PDFName.of("Filter"))) ops = zlib.inflateSync(ops);
  ops = ops.toString("latin1");
  const resources = page.node.Resources();
  const gsName = (ops.match(/\/(\S+) gs/) || [])[1];
  const gs = gsName && resources.lookup(PDFName.of("ExtGState"), PDFDict).lookup(PDFName.of(gsName), PDFDict);
  const fontName = (ops.match(/\/(\S+) [\d.]+ Tf/) || [])[1];
  const font = fontName && resources.lookup(PDFName.of("Font"), PDFDict).lookup(PDFName.of(fontName), PDFDict);
  return {
    ca: gs ? Number(gs.get(PDFName.of("ca")).toString()) : null,
    rg: ((ops.match(/([\d.]+) ([\d.]+) ([\d.]+) rg/) || []).slice(1)).map(Number),
    font: font ? font.get(PDFName.of("BaseFont")).toString() : null
  };
}

describe("Add Watermark (Stage 4.4d)", { timeout: 300_000 }, () => {
  let base;
  let close;

  before(async () => { ({ base, close } = await startServer()); });
  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
  });

  describe("text, placement and look (the same code the page runs)", () => {
    it("accepts Latin text and refuses anything else, listing each bad character once (invisible ones by name)", async () => {
      const ok = encoderOf(await helvetica());
      const refused = text => { try { watermark.checkText(text, ok); return null; } catch (err) { return err.message; } };
      assert.equal(watermark.checkText("  Draft – copy No. 2? ©2026 é€  ", ok), "Draft – copy No. 2? ©2026 é€"); // trimmed
      assert.equal(refused("copy №2"), "These characters can't be used: №. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("Ωmega Ω"), "These characters can't be used: Ω. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("नमस्ते"), "These characters can't be used: न, म, स, ्, त, े. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("OK 😀 😀"), "These characters can't be used: 😀. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("a\nb\r\nc\td\te"), "These characters can't be used: line break, tab. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("zero​width"), "These characters can't be used: invisible character U+200B. Use Latin letters, digits and common punctuation.");
      assert.equal(refused("   "), "Enter the watermark text.");
      assert.equal(refused("W".repeat(61)), "The text is 61 characters long. Use at most 60.");
      assert.equal(refused("W".repeat(60)), null);
    });

    it("the copied placement function gives the same output coordinates as pageNumbers.js (4 rotations and an offset crop box)", async () => {
      const marks = async toPage => {
        const doc = await PDFDocument.load(await makePdf(PAGES.map(([, spec]) => spec)));
        const font = await doc.embedFont(StandardFonts.Helvetica);
        for (const page of doc.getPages()) {
          const rotation = page.getRotation().angle;
          const [x, y] = toPage(50, 60, page.getCropBox(), rotation);
          page.drawText("MARK", { x, y, size: 10, font, rotate: degrees(rotation) });
        }
        return (await textOf(Buffer.from(await doc.save()))).map(p => ({ ...p.items.find(t => t.str === "MARK"), height: p.height }));
      };
      const [a, b] = [await marks(watermark.toPage), await marks(numbering.toPage)];
      a.forEach((mark, i) => {
        const label = PAGES[i][0];
        assert.deepEqual([mark.x, mark.y, mark.angle].map(v => Math.round(v * 1000) / 1000), [b[i].x, b[i].y, b[i].angle].map(v => Math.round(v * 1000) / 1000), `${label}: same output`);
        assert.ok(Math.abs(mark.x - 50) < 0.01 && Math.abs(mark.height - mark.y - 60) < 0.01 && Math.abs(mark.angle) < 0.01, `${label}: at (50, 60) from the visible bottom-left, upright`);
      });
    });

    it("every angle and position on 0/90/180/270 pages and an offset crop box: the angle seen, centred, inside the page", async () => {
      const input = await makePdf(PAGES.map(([, spec]) => spec));
      for (const angle of Object.keys(watermark.ANGLES)) {
        for (const position of watermark.POSITIONS) {
          const doc = await PDFDocument.load(input);
          await watermark.addWatermark(lib, doc, { text: "CONFIDENTIAL", angle, position, size: "large", opacity: "30", color: "gray" });
          const pages = await textOf(Buffer.from(await doc.save()));
          pages.forEach((page, i) => {
            const where = `${angle}/${position} on ${PAGES[i][0]}`;
            const mark = page.items.find(t => t.str === "CONFIDENTIAL");
            assert.ok(mark, where);
            assert.ok(Math.abs(mark.angle - watermark.ANGLES[angle]) < 0.01, `${where}: seen at ${mark.angle}°`);
            const { corners, centre } = boxOf(mark);
            assert.ok(Math.abs(centre[0] - page.width / 2) < 0.5, `${where}: centred across (${centre[0]} of ${page.width})`);
            const margin = Math.max(8, 28 * Math.min(page.width, page.height) / 595);
            const ys = corners.map(c => c[1]);
            if (position === "center") assert.ok(Math.abs(centre[1] - page.height / 2) < 0.5, `${where}: centred down`);
            if (position === "top") assert.ok(Math.abs(Math.min(...ys) - margin) < 0.5, `${where}: top margin ${Math.min(...ys)}`);
            if (position === "bottom") assert.ok(Math.abs(page.height - Math.max(...ys) - margin) < 0.5, `${where}: bottom margin`);
            for (const [x, y] of corners) assert.ok(x >= margin - 0.5 && x <= page.width - margin + 0.5 && y >= margin - 0.5 && y <= page.height - margin + 0.5, `${where}: corner (${x}, ${y}) inside the margins`);
          });
        }
      }
    });

    it("the longest allowed text (\"W\" x 60) fits inside A5 landscape at every angle, position and size; A3 is scaled up", async () => {
      const input = await makePdf([{ size: A5_LANDSCAPE }, { size: A5_LANDSCAPE, rotate: 90 }]);
      for (const angle of Object.keys(watermark.ANGLES)) {
        for (const position of watermark.POSITIONS) {
          for (const size of Object.keys(watermark.SIZES)) {
            const doc = await PDFDocument.load(input);
            await watermark.addWatermark(lib, doc, { text: "W".repeat(60), angle, position, size, opacity: "30", color: "gray" });
            for (const [i, page] of (await textOf(Buffer.from(await doc.save()))).entries()) {
              const mark = page.items.find(t => t.str === "W".repeat(60));
              const where = `${angle}/${position}/${size} page ${i + 1}`;
              assert.ok(mark && mark.size > 4, `${where}: drawn, ${mark?.size} pt`);
              for (const [x, y] of boxOf(mark).corners) assert.ok(x >= 0 && x <= page.width && y >= 0 && y <= page.height, `${where}: (${x.toFixed(1)}, ${y.toFixed(1)}) inside ${page.width} x ${page.height}`);
            }
          }
        }
      }
      const font = await helvetica();
      const small = watermark.layout(font, "DRAFT", 420, 595, { size: "medium", angle: "horizontal" }).fontSize;
      const large = watermark.layout(font, "DRAFT", 842, 1191, { size: "medium", angle: "horizontal" }).fontSize;
      assert.ok(Math.abs(large / small - 842 / 420) < 0.01, `short text keeps its size ratio: ${large / small}`);
    });

    it("writes the chosen opacity and color, in Helvetica", async () => {
      for (const [opacity, color] of [["10", "gray"], ["20", "red"], ["30", "blue"], ["50", "gray"]]) {
        const doc = await PDFDocument.load(await makePdf([{}]));
        await watermark.addWatermark(lib, doc, { text: "DRAFT", opacity, color, angle: "diagonal", position: "center", size: "medium" });
        const saved = await PDFDocument.load(await doc.save());
        const d = drawingOf(saved, saved.getPage(0));
        assert.deepEqual(d, { ca: Number(opacity) / 100, rg: watermark.COLORS[color], font: "/Helvetica" }, `${opacity}% ${color}`);
      }
    });
  });

  describe("page and registration", () => {
    it("the route, sitemap, homepage card and dashboard link are in place", async () => {
      assert.equal((await fetch(base + "/add-watermark")).status, 200);
      const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
      assert.equal((sitemap.match(/<loc>https:\/\/quickconvert\.online\/add-watermark<\/loc>/g) || []).length, 1);
      assert.match(await (await fetch(base + "/")).text(), /<a href="\/add-watermark" class="qhp-tool" data-tool data-keywords="[^"]*watermark[^"]*">/);
      assert.match(fs.readFileSync(path.join(PUBLIC, "pages", "dashboard.html"), "utf8"), /<li><a href="\/add-watermark"><i data-lucide="stamp"><\/i> Add Watermark<\/a><\/li>/);
    });

    it("has a title, description, canonical link, Open Graph tags and FAQ structured data; US spelling", async () => {
      const html = await (await fetch(base + "/add-watermark")).text();
      assert.match(html, /<title>Add Watermark to PDF Online Free \| QuickConvert<\/title>/);
      const description = (html.match(/<meta name="description"\s+content="([^"]+)"/) || [])[1] || "";
      assert.ok(description.length >= 70 && description.length <= 160, `description length ${description.length}`);
      assert.match(html, /<link rel="canonical" href="https:\/\/quickconvert\.online\/add-watermark">/);
      for (const [property, value] of [["og:title", /Add Watermark/], ["og:description", /not uploaded/], ["og:type", /^website$/],
        ["og:url", /^https:\/\/quickconvert\.online\/add-watermark$/], ["og:image", /^https:\/\/quickconvert\.online\/images\/share\/quickconvert-share-v1\.png$/]]) {
        assert.match((html.match(new RegExp(`<meta property="${property}" content="([^"]+)">`)) || [])[1] || "", value, property);
      }
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1])).find(d => d["@type"] === "FAQPage");
      assert.ok(faq && faq.mainEntity.length >= 3);
      const shownText = html.replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
      for (const q of faq.mainEntity) assert.ok(shownText.includes(q.acceptedAnswer.text), `answer shown: ${q.name}`);
      const main = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0];
      assert.doesNotMatch(main, /centre|organis|colour|grey/i, "US spelling");
    });

    it("says truthfully that a watermark is not a security feature, and its limits; the script sends nothing", async () => {
      const html = await (await fetch(base + "/add-watermark")).text();
      const own = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0].replace(/<a\b[\s\S]*?<\/a>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&quot;/g, "\"");
      for (const text of [/A visible watermark is a label, not a security feature\./, /Anyone with PDF editing software can remove or cover it/,
        /does not stop anyone from copying, printing or sharing the file/, /The text is real text, so it can be selected, searched and copied/,
        /Form fields and some annotations are drawn on top of it/, /It always fits inside the page, so long text is drawn smaller/,
        /Other alphabets, emoji, tabs and line breaks are refused/, /Processed In your browser\. The PDF is not uploaded\./,
        /Encrypted or password-protected PDFs are refused/]) {
        assert.match(own, text);
      }
      for (const claim of [/\bprotects? your (PDF|document|file)/i, /\bsecure(s|d)? your/i, /cannot be removed/i, /tamper-?proof/i, /prevents? copying/i, /never stored/i, /any (language|alphabet)/i]) assert.doesNotMatch(own, claim);
      const script = fs.readFileSync(path.join(PUBLIC, "js", "tools", "watermark.js"), "utf8");
      assert.doesNotMatch(script, /\bfetch\(|XMLHttpRequest|sendBeacon|\burl:\s*"|QCTools\.init\(/);
      assert.doesNotMatch(script, /ignoreEncryption\s*:/);
      assert.doesNotMatch(script, /setRotation|setCropBox|setMediaBox|setSize|removePage|insertPage|addAnnot|createTextField/, "it never changes a page's rotation, boxes or order, and adds no annotation");
      assert.match(html, /<script src="\/js\/core\/pdfLibLoader\.js\?v=1"><\/script>\s*<script src="\/js\/tools\/watermark\.js\?v=2"><\/script>/);
    });
  });

  describe("in a real browser", { skip }, () => {
    let browser;
    let inputs;
    let downloads;

    before(async () => {
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-watermark-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-watermark-downloads-"));
      const write = (name, data) => fs.writeFileSync(path.join(inputs, name), data);
      write("six.pdf", await makePdf(Array.from({ length: 6 }, () => ({}))));
      write("rotated.pdf", await makePdf([{}, { rotate: 90 }, { rotate: 180 }, { rotate: 270 }]));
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

    async function open(width = 1280, route = "/add-watermark") {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(base + route);
      await browser.waitFor("document.readyState === 'complete' && !!document.getElementById('siteHeader')");
      if (route === "/add-watermark") await browser.waitFor("!!window.QCTools && !!window.QCPdfLib && /^Preview:/.test(document.getElementById('watermarkPreview').textContent)");
      await sleep(150);
    }
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const preview = () => browser.evaluate(`document.getElementById("watermarkPreview").textContent`);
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
    const downloadsSoFar = () => browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;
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

    it("shows a live preview line, and the same refusal messages as the code", async () => {
      await open();
      assert.equal(await preview(), "Preview: “CONFIDENTIAL”, 30% opacity, diagonal, gray, on every page.");
      await set("watermarkText", "Ωmega Ω\t");
      // Stage 5.5: pdf-lib loads on demand, so text Helvetica must check may first show "Getting ready…".
      const refusal = "These characters can't be used: Ω. Use Latin letters, digits and common punctuation.";
      await browser.waitFor(`document.getElementById("watermarkPreview").textContent === ${JSON.stringify(refusal)}`, 15_000, "refusal after pdf-lib loads");
      assert.equal(await preview(), refusal);
      await set("watermarkText", "A\tB 😀");
      assert.equal(await preview(), "These characters can't be used: tab, 😀. Use Latin letters, digits and common punctuation.");
      await set("watermarkText", "DRAFT");
      await set("opacity", "50");
      await set("angle", "diagonal-down");
      await set("color", "red");
      assert.equal(await preview(), "Preview: “DRAFT”, 50% opacity, diagonal, falling, red, on every page.");
    });

    it("selected pages: only pages 2 and 4 change; their original content stays; nothing is sent", async () => {
      await open();
      await choose("six.pdf");
      assert.equal(await preview(), "Preview: “CONFIDENTIAL”, 30% opacity, diagonal, gray, on all 6 pages.");
      await set("watermarkPages", "range");
      await set("pageRange", "2, 4");
      await set("watermarkText", "DRAFT");
      assert.equal(await preview(), "Preview: “DRAFT”, 30% opacity, diagonal, gray, on 2 of 6 pages.");
      const from = mark();
      await submit();
      const out = await nextDownload();
      assert.equal(out.name, "six-watermarked.pdf");
      assert.deepEqual(requestsSince(from), [], "no request while watermarking (no POST, nothing leaves the machine)");
      const input = fs.readFileSync(path.join(inputs, "six.pdf"));
      const [before, after] = [await textOf(input), await textOf(out.bytes)];
      assert.deepEqual(after.map(p => p.items.filter(t => t.str === "DRAFT").length), [0, 1, 0, 1, 0, 0]);
      assert.deepEqual(after.map(p => p.items.filter(t => t.str !== "DRAFT").map(t => [t.str, t.raw])), before.map(p => p.items.map(t => [t.str, t.raw])), "the original text extracts the same");
      const [a, b] = [await pageFacts(input), await pageFacts(out.bytes)];
      assert.equal(b.length, a.length);
      a.forEach((page, i) => {
        assert.deepEqual([b[i].media, b[i].crop, b[i].rotation, b[i].ownRotate], [page.media, page.crop, page.rotation, page.ownRotate], `page ${i + 1}: size, boxes, rotation`);
        assert.deepEqual(b[i].contents.filter(ref => page.contents.includes(ref)), page.contents, `page ${i + 1}: original streams present, in order`);
        for (const ref of page.contents) assert.equal(b[i].bytes[ref], page.bytes[ref], `page ${i + 1}: stream ${ref} unchanged`);
        assert.equal(b[i].contents.length - page.contents.length, [1, 3].includes(i) ? 3 : 0, `page ${i + 1}: streams added`);
      });
      const facts = await browser.evaluate(`[...document.querySelectorAll(".qc-result-facts li")].map(li => li.textContent)`);
      assert.deepEqual(facts.slice(-1), ["“DRAFT” added to 2 of 6 pages — in your browser; nothing was uploaded"]);
    });

    it("rotated pages from the page itself: the watermark rises at 45° as the reader sees it, centred", async () => {
      await open();
      await choose("rotated.pdf");
      await submit();
      const out = await nextDownload();
      for (const [i, page] of (await textOf(out.bytes)).entries()) {
        const markText = page.items.find(t => t.str === "CONFIDENTIAL");
        assert.ok(Math.abs(markText.angle - 45) < 0.01, `page ${i + 1}: ${markText.angle}°`);
        const { centre } = boxOf(markText);
        assert.ok(Math.abs(centre[0] - page.width / 2) < 0.5 && Math.abs(centre[1] - page.height / 2) < 0.5, `page ${i + 1}: centred`);
      }
      assert.deepEqual((await pageFacts(out.bytes)).map(p => p.rotation), [0, 90, 180, 270]);
    });

    it("keeps links, bookmarks, form fields, title and author", async () => {
      await open();
      await choose("rich.pdf");
      await submit();
      const out = await nextDownload();
      const doc = await PDFDocument.load(out.bytes, { updateMetadata: false });
      const [p1, p2] = doc.getPages();
      const link = doc.context.lookup(p1.node.Annots().get(0), PDFDict);
      assert.equal(link.lookup(PDFName.of("Dest")).get(0).toString(), p2.ref.toString());
      assert.equal(doc.catalog.lookup(PDFName.of("Outlines")).lookup(PDFName.of("First")).lookup(PDFName.of("Dest")).get(0).toString(), p2.ref.toString());
      assert.deepEqual(doc.getForm().getFields().map(f => [f.getName(), f.getText()]), [["name", "Ada"]]);
      assert.deepEqual([doc.getTitle(), doc.getAuthor()], ["Rich title", "Rich author"]);
      assert.equal(p1.node.Annots().size(), 2, "no annotation added (the link and the field widget only)");
    });

    it("refuses bad text on submit, and an encrypted, damaged or over-300-page PDF", async () => {
      await open();
      await choose("six.pdf");
      for (const [text, message] of [
        ["नमस्ते", "These characters can't be used: न, म, स, ्, त, े. Use Latin letters, digits and common punctuation."],
        ["W".repeat(61), "The text is 61 characters long. Use at most 60."],
        ["  ", "Enter the watermark text."]
      ]) {
        await set("watermarkText", text);
        const before = downloadsSoFar();
        await submit();
        await sleep(200);
        assert.deepEqual(await status(), { kind: "error", text: message });
        assert.equal(downloadsSoFar(), before, "nothing downloaded");
      }
      for (const [file, message] of [
        ["encrypted.pdf", "This PDF is encrypted or password-protected. Remove the protection and try again."],
        ["damaged.pdf", "This file is not a valid PDF or is damaged."],
        ["long.pdf", "This PDF has 301 pages. Watermark up to 300 pages at a time (use Split PDF first)."]
      ]) {
        await open();
        await choose(file, true);
        assert.deepEqual(await status(), { kind: "error", text: message });
        const before = downloadsSoFar();
        await submit();
        await sleep(200);
        assert.deepEqual(await status(), { kind: "error", text: message });
        assert.equal(downloadsSoFar(), before);
      }
    });

    it("works from the keyboard with visible focus rings; the range field appears only for Selected pages", async () => {
      await open();
      await choose("six.pdf");
      await browser.evaluate(`document.getElementById("fileInput").focus(), true`);
      const tab = async () => { for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }); await sleep(50); };
      const seen = [];
      for (let i = 0; i < 10; i += 1) {
        await tab();
        seen.push(await browser.evaluate(`(() => { const a = document.activeElement; const s = getComputedStyle(a); return (a.id || a.textContent.trim()) + (a.matches(":focus-visible") && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 ? "" : " (no ring)"); })()`));
      }
      assert.deepEqual(seen, ["✕", "watermarkText", "opacity", "watermarkSize", "angle", "position", "color", "watermarkPages", "Add watermark", seen[9]], "the hidden range field is skipped");
      await set("watermarkPages", "range");
      assert.equal(await browser.evaluate(`!!document.querySelector("[data-watermark-range]").getClientRects().length`), true);
      assert.deepEqual(await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live")]; })()`), ["status", "polite"]);
    });

    for (const width of [360, 1280]) {
      it(`at ${width}px the options fit without horizontal overflow`, async () => {
        await open(width);
        await choose("six.pdf");
        await set("watermarkPages", "range");
        await set("watermarkText", "W".repeat(60));
        const m = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const out = [];
          for (const el of document.querySelectorAll("#convertForm select, #convertForm input:not([type=file]), #convertForm button, #watermarkPreview")) {
            const r = el.getBoundingClientRect();
            if (r.width && (r.left < card.left - 0.5 || r.right > card.right + 0.5)) out.push(el.id || el.textContent.trim());
          }
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, problems: out };
        })()`);
        assert.equal(m.overflow, 0);
        assert.deepEqual(m.problems, []);
      });
    }

    // The Organize menu now holds six tools: each must be inside the window and reachable by keyboard.
    for (const width of [360, 768, 1280]) {
      it(`at ${width}px the header's Organize menu (six entries) fits and every entry is reachable by keyboard`, async () => {
        await open(width, "/");
        const press = async key => {
          const codes = { Tab: 9, Enter: 13 };
          for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: codes[key], ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}) });
          await sleep(80);
        };
        if (await browser.evaluate(`getComputedStyle(document.getElementById("mobileMenuBtn")).display !== "none"`)) {
          await browser.evaluate(`document.getElementById("mobileMenuBtn").focus(), true`);
          await press("Enter");
          await browser.waitFor(`document.getElementById("siteMenu").classList.contains("is-open")`, 5000, "mobile menu open");
        }
        await browser.evaluate(`document.querySelector('[aria-controls="qchOrganize"]').focus(), true`);
        await press("Enter");
        await browser.waitFor(`!document.getElementById("qchOrganize").hidden`, 5000, "Organize menu open");
        const reached = [];
        const boxes = [];
        for (let i = 0; i < 9; i += 1) {
          await press("Tab");
          const href = await browser.evaluate(`document.activeElement.closest("#qchOrganize") ? document.activeElement.getAttribute("href") : null`);
          if (!href) break;
          await browser.evaluate(`document.activeElement.scrollIntoView({ block: "nearest" }), true`);
          const box = await browser.evaluate(`(() => { const r = document.activeElement.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: r.height, w: innerWidth, vh: innerHeight }; })()`);
          assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.vh, `@${width} ${href} inside the window ${JSON.stringify(box)}`);
          assert.ok(box.h >= 44, `@${width} ${href} is ${box.h}px tall`);
          reached.push(href);
          boxes.push(box);
        }
        assert.deepEqual(reached, ["/merge-pdf", "/split-pdf", "/rotate-pdf", "/organize-pdf", "/add-page-numbers", "/add-watermark"], `@${width}`);
        const menu = await browser.evaluate(`(() => { const r = document.getElementById("qchOrganize").getBoundingClientRect(); return { top: r.top, bottom: r.bottom, vh: innerHeight }; })()`);
        console.log(`# @${width}px Organize menu: top ${Math.round(menu.top)}, bottom ${Math.round(menu.bottom)}, window height ${menu.vh}`);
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
