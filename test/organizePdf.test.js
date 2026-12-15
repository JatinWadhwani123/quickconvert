// Phase 4 Stage 4.4b: Organize PDF (reorder and delete pages) in the browser with the
// self-hosted pdf-lib. Proof comes from the output files read back with pdf-lib (and
// opened with pdf.js): page order (every test page has its own size), deleted pages and
// their content really gone, links/bookmarks/form fields of kept pages kept, page labels
// removed, title and author kept, rotation kept (including one inherited from a nested
// page tree). Also: Restore all pages, the last page cannot be deleted, a one-page PDF,
// refusals, keyboard use and focus, the live region, no network requests, 300 rows
// updated in place, layout at 360/1280 px, the page's SEO tags and truthful copy.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { PDFDocument, PDFName, PDFNumber, PDFString, PDFDict, StandardFonts } = require("pdf-lib");

const { startServer, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const PLAIN = [[200, 100], [300, 150], [400, 200]];
const MARKER = "SECRET-PAGE-2";

async function makePdf(sizes, prepare = () => {}) {
  const pdf = await PDFDocument.create();
  for (const size of sizes) pdf.addPage(size);
  await prepare(pdf);
  return Buffer.from(await pdf.save());
}

// Links, bookmarks, form fields, page labels, title/author, and a marker in an
// uncompressed stream on page 2 (to prove a deleted page's content leaves the file).
async function richPdf() {
  return makePdf(PLAIN, async doc => {
    doc.setTitle("Rich title");
    doc.setAuthor("Rich author");
    const ctx = doc.context;
    const pages = doc.getPages();
    const link = (page, dict) => page.node.addAnnot(ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 50, 20], Border: [0, 0, 0], ...dict })));
    link(pages[0], { Dest: [pages[2].ref, "Fit"] });
    link(pages[2], { Dest: [pages[1].ref, "Fit"] });
    link(pages[0], { A: { S: "URI", URI: PDFString.of("https://example.com/") } });
    const outlines = ctx.nextRef(), b1 = ctx.nextRef(), b2 = ctx.nextRef();
    ctx.assign(b1, ctx.obj({ Title: PDFString.of("Third"), Parent: outlines, Next: b2, Dest: [pages[2].ref, "Fit"] }));
    ctx.assign(b2, ctx.obj({ Title: PDFString.of("Second"), Parent: outlines, Prev: b1, Dest: [pages[1].ref, "Fit"] }));
    ctx.assign(outlines, ctx.obj({ Type: "Outlines", First: b1, Last: b2, Count: 2 }));
    doc.catalog.set(PDFName.of("Outlines"), outlines);
    const form = doc.getForm();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const kept = form.createTextField("name");
    kept.setText("Ada");
    kept.addToPage(pages[0], { x: 60, y: 10, width: 100, height: 20, font });
    form.createTextField("gone").addToPage(pages[1], { x: 60, y: 10, width: 100, height: 20, font });
    pages[1].node.addContentStream(ctx.register(ctx.stream(`BT /F1 12 Tf (${MARKER}) Tj ET`)));
    doc.catalog.set(PDFName.of("PageLabels"), ctx.obj({ Nums: [0, { S: "r" }] }));
  });
}

// Pages 1 and 2 sit in an intermediate page-tree node that sets /Rotate 90.
async function nestedPdf() {
  return makePdf(PLAIN, doc => {
    const ctx = doc.context;
    const [p1, p2, p3] = doc.getPages();
    const rootRef = doc.catalog.get(PDFName.of("Pages"));
    const midRef = ctx.register(ctx.obj({ Type: "Pages", Kids: [p1.ref, p2.ref], Count: 2, Parent: rootRef, Rotate: 90 }));
    p1.node.set(PDFName.of("Parent"), midRef);
    p2.node.set(PDFName.of("Parent"), midRef);
    const root = doc.catalog.Pages();
    root.set(PDFName.of("Kids"), ctx.obj([midRef, p3.ref]));
    root.set(PDFName.of("Count"), ctx.obj(3));
  });
}

async function read(bytes) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pages = doc.getPages();
  const refs = pages.map(p => p.ref.toString());
  const where = ref => { const i = refs.indexOf(ref?.toString()); return i < 0 ? "missing" : i + 1; };
  const links = [];
  pages.forEach((page, i) => {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let k = 0; k < annots.size(); k += 1) {
      const a = doc.context.lookup(annots.get(k), PDFDict);
      if (a.get(PDFName.of("Subtype"))?.toString() !== "/Link") continue;
      const dest = a.lookup(PDFName.of("Dest"));
      links.push(dest ? `p${i + 1}→p${where(dest.get(0))}` : `p${i + 1}→${a.lookup(PDFName.of("A")).lookup(PDFName.of("URI")).decodeText()}`);
    }
  });
  const bookmarks = [];
  const outlines = doc.catalog.lookup(PDFName.of("Outlines"));
  for (let item = outlines?.lookup(PDFName.of("First")); item; item = item.lookup(PDFName.of("Next"))) {
    bookmarks.push(`${item.lookup(PDFName.of("Title")).decodeText()}→p${where(item.lookup(PDFName.of("Dest")).get(0))}`);
  }
  const pageObjects = doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFDict && o.get(PDFName.of("Type"))?.toString() === "/Page").length;
  return {
    sizes: pages.map(p => { const { width, height } = p.getSize(); return [Math.round(width), Math.round(height)]; }),
    rotations: pages.map(p => p.getRotation().angle),
    links,
    bookmarks,
    fields: doc.catalog.get(PDFName.of("AcroForm")) ? doc.getForm().getFields().map(f => f.getName()) : [],
    labels: Boolean(doc.catalog.get(PDFName.of("PageLabels"))),
    title: doc.getTitle(),
    author: doc.getAuthor(),
    marker: bytes.includes(Buffer.from(MARKER)),
    pageObjects
  };
}
// Independent check that the file is valid: pdf.js opens it and counts its pages.
async function pdfjsPages(bytes) {
  const pdfjs = await import(pathToFileURL(path.join(ROOT, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")).href);
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, verbosity: 0 });
  try { return (await task.promise).numPages; } finally { await task.destroy(); }
}

describe("Organize PDF (Stage 4.4b)", { timeout: 300_000 }, () => {
  let base;
  let close;

  before(async () => { ({ base, close } = await startServer()); });
  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
  });

  describe("page and registration", () => {
    it("the route, sitemap, homepage card and dashboard link are in place", async () => {
      assert.equal((await fetch(base + "/organize-pdf")).status, 200);
      const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
      assert.equal((sitemap.match(/<loc>https:\/\/quickconvert\.online\/organize-pdf<\/loc>/g) || []).length, 1);
      const home = await (await fetch(base + "/")).text();
      assert.match(home, /<a href="\/organize-pdf" class="qhp-tool" data-tool data-keywords="[^"]*reorder[^"]*">/);
      const dashboard = fs.readFileSync(path.join(PUBLIC, "pages", "dashboard.html"), "utf8");
      assert.match(dashboard, /<li><a href="\/organize-pdf"><i data-lucide="list-ordered"><\/i> Organize PDF<\/a><\/li>/);
    });

    it("uses the US spelling throughout: URL, title, H1, menu, copy and file name", async () => {
      const html = await (await fetch(base + "/organize-pdf")).text();
      assert.match(html, /<title>Organize PDF Pages Online Free \| QuickConvert<\/title>/);
      assert.match(html, /<h1 id="toolTitle">Organize PDF Pages Online<\/h1>/);
      assert.match(html, /<a href="\/organize-pdf" data-keywords="[^"]+">Organize PDF<\/a>/);
      const main = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0];
      assert.doesNotMatch(main, /organis/i, "no British spelling in the page's own copy");
      assert.match(main, /yourfile-organized\.pdf/);
      const script = fs.readFileSync(path.join(PUBLIC, "js", "tools", "organizePdf.js"), "utf8");
      assert.match(script, /-organized\.pdf/);
    });

    it("has a title, description, canonical link, Open Graph tags and FAQ structured data", async () => {
      const html = await (await fetch(base + "/organize-pdf")).text();
      const description = (html.match(/<meta name="description"\s+content="([^"]+)"/) || [])[1] || "";
      assert.ok(description.length >= 70 && description.length <= 160, `description length ${description.length}`);
      assert.match(html, /<link rel="canonical" href="https:\/\/quickconvert\.online\/organize-pdf">/);
      for (const [property, value] of [["og:title", /Organize PDF/], ["og:description", /not uploaded/], ["og:type", /^website$/],
        ["og:url", /^https:\/\/quickconvert\.online\/organize-pdf$/], ["og:image", /^https:\/\/quickconvert\.online\/images\/share\/quickconvert-share-v1\.png$/]]) {
        assert.match((html.match(new RegExp(`<meta property="${property}" content="([^"]+)">`)) || [])[1] || "", value, property);
      }
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1])).find(d => d["@type"] === "FAQPage");
      assert.ok(faq && faq.mainEntity.length >= 3);
      for (const q of faq.mainEntity) assert.ok(html.includes(q.acceptedAnswer.text), `answer shown: ${q.name}`);
    });

    it("says truthfully what is kept and what is not; the script sends nothing and never loads encrypted files", async () => {
      const html = await (await fetch(base + "/organize-pdf")).text();
      const own = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0].replace(/<a\b[\s\S]*?<\/a>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      for (const text of [/Processed In your browser\. The PDF is not uploaded\./, /Deleted pages are removed from the file, together with the links and bookmarks that pointed to them/,
        /page labels such as i, ii, iii\) is removed/, /signature will no longer be valid/, /There are no page previews yet/,
        /The document title and author are kept, and so are the bookmarks, links and form fields that belong to the pages you keep/,
        /Encrypted or password-protected PDFs are refused/]) {
        assert.match(own, text);
      }
      for (const claim of [/compress/i, /OCR/, /never stored/i, /100% (secure|private)/i, /instantly/i, /preview(s)? (of|for) (every|each)/i]) assert.doesNotMatch(own, claim);
      const script = fs.readFileSync(path.join(PUBLIC, "js", "tools", "organizePdf.js"), "utf8");
      assert.doesNotMatch(script, /\bfetch\(|XMLHttpRequest|sendBeacon|\burl:\s*"|QCTools\.init\(/, "sends nothing to a server");
      assert.doesNotMatch(script, /ignoreEncryption\s*:/);
      assert.doesNotMatch(script, /copyPages/, "builds the output from the original document (keeps more)");
      assert.match(html, /<script src="\/js\/core\/pdfLibLoader\.js\?v=1"><\/script>\s*<script src="\/js\/tools\/organizePdf\.js\?v=2"><\/script>/);
    });
  });

  describe("in a real browser", { skip }, () => {
    let browser;
    let inputs;
    let downloads;

    before(async () => {
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-organize-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-organize-downloads-"));
      const write = (name, data) => fs.writeFileSync(path.join(inputs, name), data);
      write("plain.pdf", await makePdf(PLAIN));
      write("rich.pdf", await richPdf());
      write("nested.pdf", await nestedPdf());
      write("one.pdf", await makePdf([[595, 842]]));
      write("many.pdf", await makePdf(Array.from({ length: 300 }, (_, i) => [100 + i, 100])));
      write("encrypted.pdf", await makePdf([[200, 200]], pdf => {
        pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: "Standard", V: 1, R: 2, O: "x", U: "y", P: -4 }));
      }));
      write("damaged.pdf", Buffer.from("This is not a PDF file."));
      write("long.pdf", await makePdf(Array.from({ length: 301 }, () => [50, 50])));
      browser = await launchBrowser();
      await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    });

    after(async () => {
      await browser?.close();
      for (const dir of [inputs, downloads]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    async function open(width = 1280) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 1024 });
      await browser.navigate(`${base}/organize-pdf`);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCPdfLib && !!document.getElementById('fileInput')");
      await sleep(150);
    }
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    async function choose(name, expectRows = true) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, name)] });
      if (expectRows) await browser.waitFor(`document.querySelectorAll("#pageList li").length > 0`, 15_000, "pages listed");
      else await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "error"`, 15_000, "refusal shown");
    }
    const rows = () => browser.evaluate(`[...document.querySelectorAll("#pageList li")].map(li => {
      const [up, down, del] = li.querySelectorAll(".pdf-item-actions button");
      return { badge: li.querySelector(".qc-file-badge").textContent, name: li.querySelector(".qc-file-name").textContent,
        up: !up.disabled, down: !down.disabled, del: !del.disabled };
    })`);
    const names = async () => (await rows()).map(r => r.name);
    const click = label => browser.evaluate(`(() => { const b = document.querySelector('#pagesPanel button[aria-label=${JSON.stringify(label)}]'); if (!b) throw new Error("no button " + ${JSON.stringify(label)}); b.click(); return true; })()`);
    const restore = () => browser.evaluate(`document.getElementById("restorePages").click(), true`);
    const focused = () => browser.evaluate(`document.activeElement?.getAttribute("aria-label") || document.activeElement?.id || ""`);
    const note = () => browser.evaluate(`document.getElementById("pagesNote").textContent`);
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
    async function save() {
      const from = mark();
      await submit();
      const out = await nextDownload();
      return { ...out, requests: requestsSince(from) };
    }
    const downloadsSoFar = () => browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;

    it("lists every page with its position, size and controls; ↑ off on the first row, ↓ off on the last", async () => {
      await open();
      await choose("plain.pdf");
      assert.deepEqual(await rows(), [
        { badge: "1.", name: "Page 1", up: false, down: true, del: true },
        { badge: "2.", name: "Page 2", up: true, down: true, del: true },
        { badge: "3.", name: "Page 3", up: true, down: false, del: true }
      ]);
      const meta = await browser.evaluate(`[...document.querySelectorAll("#pageList .qc-file-meta")].map(m => m.textContent)`);
      assert.deepEqual(meta, ["71 × 35 mm · landscape", "106 × 53 mm · landscape", "141 × 71 mm · landscape"]);
      const labels = await browser.evaluate(`[...document.querySelectorAll("#pageList li")[1].querySelectorAll("button")].map(b => [b.type, b.getAttribute("aria-label")])`);
      assert.deepEqual(labels, [["button", "Move page 2 up"], ["button", "Move page 2 down"], ["button", "Delete page 2"]]);
      assert.equal(await note(), "3 of 3 pages, in the order they will be saved.");
      assert.equal(await browser.evaluate(`document.getElementById("restorePages").disabled`), true, "nothing to restore yet");
      await submit();
      assert.deepEqual(await status(), { kind: "error", text: "No changes yet. Move or delete pages first." });
    });

    it("moves and deletes with announcements and kept focus; the PDF follows the list exactly (no requests)", async () => {
      await open();
      await choose("plain.pdf");
      await click("Move page 3 up");
      assert.deepEqual(await status(), { kind: "info", text: "Page 3 moved to position 2 of 3." });
      assert.equal(await focused(), "Move page 3 up");
      await click("Move page 3 up");
      assert.equal(await focused(), "Move page 3 down", "at the top, ↑ is off, so focus moves to ↓");
      assert.deepEqual(await names(), ["Page 3", "Page 1", "Page 2"]);
      await click("Delete page 1");
      assert.deepEqual(await status(), { kind: "info", text: "Page 1 deleted. 2 of 3 pages left." });
      assert.equal(await focused(), "Delete page 2", "focus goes to the row now in that place");
      assert.deepEqual(await rows(), [
        { badge: "1.", name: "Page 3", up: false, down: true, del: true },
        { badge: "2.", name: "Page 2", up: true, down: false, del: true }
      ]);
      assert.equal(await browser.evaluate(`document.getElementById("restorePages").disabled`), false);
      const live = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live")]; })()`);
      assert.deepEqual(live, ["status", "polite"]);
      const out = await save();
      assert.equal(out.name, "plain-organized.pdf");
      assert.deepEqual((await read(out.bytes)).sizes, [PLAIN[2], PLAIN[1]]);
      assert.equal(await pdfjsPages(out.bytes), 2);
      assert.deepEqual(out.requests, [], "no request while organizing");
      const facts = await browser.evaluate(`[...document.querySelectorAll(".qc-result-facts li")].map(li => li.textContent)`);
      assert.deepEqual(facts.slice(-1), ["2 pages, 1 deleted — organized in your browser; nothing was uploaded"]);
    });

    it("keeps links, bookmarks and form fields of kept pages and the title and author; removes the deleted page's content, links, bookmarks and field, and the page labels", async () => {
      const input = await read(fs.readFileSync(path.join(inputs, "rich.pdf")));
      assert.deepEqual([input.links, input.bookmarks, input.fields, input.labels, input.marker, input.pageObjects],
        [["p1→p3", "p1→https://example.com/", "p3→p2"], ["Third→p3", "Second→p2"], ["name", "gone"], true, true, 3], "fixture");
      await open();
      await choose("rich.pdf");
      await click("Delete page 2");
      await click("Move page 3 up");
      const out = await save();
      const r = await read(out.bytes);
      assert.deepEqual(r.sizes, [PLAIN[2], PLAIN[0]], "order: page 3, page 1");
      assert.deepEqual(r.links, ["p2→p1", "p2→https://example.com/"], "page 1's links kept and pointing to the right page; the link to the deleted page removed");
      assert.deepEqual(r.bookmarks, ["Third→p1"], "the bookmark to the deleted page removed");
      assert.deepEqual(r.fields, ["name"], "the field on the deleted page removed");
      assert.equal(r.labels, false, "page labels removed");
      assert.deepEqual([r.title, r.author], ["Rich title", "Rich author"]);
      assert.equal(r.marker, false, "the deleted page's content is not in the file");
      assert.equal(r.pageObjects, 2, "no orphan page objects");
      assert.equal(await pdfjsPages(out.bytes), 2, "pdf.js opens the result");
    });

    it("keeps each page's rotation, including one inherited from a nested page tree", async () => {
      assert.deepEqual((await read(fs.readFileSync(path.join(inputs, "nested.pdf")))).rotations, [90, 90, 0], "fixture");
      await open();
      await choose("nested.pdf");
      const meta = await browser.evaluate(`[...document.querySelectorAll("#pageList .qc-file-meta")].map(m => m.textContent)`);
      assert.deepEqual(meta, ["35 × 71 mm · portrait", "53 × 106 mm · portrait", "141 × 71 mm · landscape"], "sizes as displayed (turned pages)");
      await click("Move page 3 up");
      await click("Move page 3 up");
      const r = await read((await save()).bytes);
      assert.deepEqual(r.sizes, [PLAIN[2], PLAIN[0], PLAIN[1]]);
      assert.deepEqual(r.rotations, [0, 90, 90]);
    });

    it("Restore all pages brings back the original order and every deleted page, and is announced", async () => {
      await open();
      await choose("plain.pdf");
      await click("Delete page 2");
      await click("Move page 3 up");
      assert.deepEqual(await names(), ["Page 3", "Page 1"]);
      await restore();
      assert.deepEqual(await names(), ["Page 1", "Page 2", "Page 3"]);
      assert.deepEqual(await status(), { kind: "info", text: "All 3 pages restored, in their original order." });
      assert.equal(await browser.evaluate(`document.getElementById("restorePages").disabled`), true);
      assert.equal(await focused(), "Move page 1 down", "focus moves to the first page's controls");
    });

    it("the last remaining page cannot be deleted, and its button and the note say so", async () => {
      await open();
      await choose("plain.pdf");
      await click("Delete page 1");
      await click("Delete page 2");
      assert.deepEqual(await rows(), [{ badge: "1.", name: "Page 3", up: false, down: false, del: false }]);
      assert.equal(await browser.evaluate(`document.querySelector("#pageList .qc-file-remove").getAttribute("aria-label")`), "Page 3 is the only page left and cannot be deleted");
      assert.equal(await note(), "Only one page is left. The last page cannot be deleted; select Restore all pages to bring the others back.");
      assert.equal(await focused(), "restorePages", "focus goes to Restore all pages");
      const out = await save();
      assert.deepEqual((await read(out.bytes)).sizes, [PLAIN[2]]);
    });

    it("a one-page PDF is listed with reordering and deleting off and a clear note", async () => {
      await open();
      await choose("one.pdf");
      assert.deepEqual(await rows(), [{ badge: "1.", name: "Page 1", up: false, down: false, del: false }]);
      assert.equal(await browser.evaluate(`document.querySelector("#pageList .qc-file-meta").textContent`), "A4 · portrait");
      assert.equal(await note(), "This PDF has one page, so there is nothing to reorder or delete.");
      await submit();
      assert.deepEqual(await status(), { kind: "error", text: "No changes yet. Move or delete pages first." });
    });

    it("refuses an encrypted PDF, a damaged file and a PDF over 300 pages, with clear messages and no download", async () => {
      for (const [file, message] of [
        ["encrypted.pdf", "This PDF is encrypted or password-protected. Remove the protection and try again."],
        ["damaged.pdf", "This file is not a valid PDF or is damaged."],
        ["long.pdf", "This PDF has 301 pages. Organize up to 300 pages at a time (use Split PDF first)."]
      ]) {
        await open();
        await choose(file, false);
        assert.deepEqual(await status(), { kind: "error", text: message }, file);
        assert.equal(await browser.evaluate(`document.getElementById("pagesPanel").hidden`), true, `${file}: no page list`);
        const before = downloadsSoFar();
        await submit();
        await sleep(200);
        assert.deepEqual(await status(), { kind: "error", text: message }, `${file}: submitting repeats the refusal`);
        assert.equal(downloadsSoFar(), before, `${file}: no download`);
      }
    });

    it("works from the keyboard with a visible focus ring", async () => {
      await open();
      await choose("plain.pdf");
      await browser.evaluate(`document.querySelector('#pageList button[aria-label="Move page 1 down"]').focus(), true`);
      for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
      await sleep(100);
      assert.deepEqual(await names(), ["Page 2", "Page 1", "Page 3"]);
      assert.equal(await focused(), "Move page 1 down");
      const ring = await browser.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return document.activeElement.matches(":focus-visible") && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0; })()`);
      assert.equal(ring, true);
      await browser.evaluate(`document.getElementById("restorePages").focus(), true`);
      assert.equal(await browser.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0; })()`), true, "Restore all pages shows a focus ring");
    });

    it("with 300 pages, a move and a delete update rows in place, without rebuilding the list (light check)", async () => {
      await open();
      await choose("many.pdf");
      assert.equal((await rows()).length, 300);
      const timing = await browser.evaluate(`(() => {
        const list = document.getElementById("pageList");
        [...list.children].forEach((li, i) => { li.__mark = i; });
        const t0 = performance.now();
        list.querySelector('button[aria-label="Move page 150 up"]').click();
        list.offsetHeight;
        const t1 = performance.now();
        list.querySelector('button[aria-label="Delete page 10"]').click();
        list.offsetHeight;
        const t2 = performance.now();
        const rebuilt = [...list.children].filter(li => li.__mark === undefined).length;
        return { move: t1 - t0, del: t2 - t1, rebuilt, count: list.children.length,
          at149: list.children[147].querySelector(".qc-file-name").textContent, badge: list.children[147].querySelector(".qc-file-badge").textContent,
          lastBadge: list.lastElementChild.querySelector(".qc-file-badge").textContent };
      })()`);
      assert.equal(timing.rebuilt, 0, "no row was recreated");
      assert.equal(timing.count, 299);
      assert.deepEqual([timing.at149, timing.badge, timing.lastBadge], ["Page 150", "148.", "299."], "positions renumbered after the delete");
      assert.ok(timing.move < 100 && timing.del < 100, `move ${timing.move.toFixed(1)} ms, delete ${timing.del.toFixed(1)} ms`);
      console.log(`# 300 rows: move ${timing.move.toFixed(1)} ms, delete ${timing.del.toFixed(1)} ms`);
    });

    for (const width of [360, 1280]) {
      it(`at ${width}px the page list and its controls fit without horizontal overflow`, async () => {
        await open(width);
        await choose("many.pdf");
        await click("Delete page 1");
        const m = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const out = [];
          for (const el of document.querySelectorAll("#pagesPanel li, #restorePages")) {
            const r = el.getBoundingClientRect();
            if (r.left < card.left - 0.5 || r.right > card.right + 0.5) out.push("outside the card: " + (el.id || el.querySelector(".qc-file-name")?.textContent));
          }
          for (const b of [...document.querySelectorAll("#pageList li")].slice(0, 5).flatMap(li => [...li.querySelectorAll("button")]).concat(document.getElementById("restorePages"))) {
            const r = b.getBoundingClientRect();
            if (r.height < 44 || r.width < 44) out.push("under 44px: " + (b.getAttribute("aria-label") || b.id) + " " + r.width + "x" + r.height);
          }
          return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, problems: out };
        })()`);
        assert.equal(m.overflow, 0, `@${width}: no horizontal overflow`);
        assert.deepEqual(m.problems, [], `@${width}`);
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
