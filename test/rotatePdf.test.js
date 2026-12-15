// Phase 4 Stage 4.4a: Rotate PDF, processed entirely in the browser with a self-hosted
// pdf-lib. Checks, from the output files read back with pdf-lib: rotation of all pages
// and of chosen pages (90, 180, 270), rotation added to an existing one, an inherited
// /Rotate (set on the page tree), results always 0/90/180/270, page count and sizes
// unchanged, the output name; refusal of encrypted and invalid PDFs and of pages that
// do not exist; no POST and no request leaving the machine while rotating; keyboard use,
// the live region and layout at 360/1280 px. Also: the page's SEO tags, truthful copy,
// the vendored pdf-lib (same bytes as node_modules), and that every page with the shared
// header or footer lists the same tools, including Rotate PDF.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PDFDocument, PDFName, PDFNumber } = require("pdf-lib");

const { startServer, ROOT } = require("./helpers");
const { launchBrowser, findBrowser, sleep, isLocal } = require("./browser");

const skip = findBrowser() ? false : "no Chromium-based browser installed";
const PUBLIC = path.join(ROOT, "public");
const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");

// Every HTML page under public/ (blog, guide and pages).
function htmlFiles(dir = PUBLIC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "vendor" ? [] : htmlFiles(full);
    return entry.name.endsWith(".html") ? [full] : [];
  });
}
// The tool links of the shared header menus / footer tool list, as [group, [[href, text]]].
const toolList = (block, groupRe) => [...block.matchAll(groupRe)].map(m => [m[1], [...m[2].matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(x => [x[1], x[2]])]);
const headerTools = html => {
  const header = (html.match(/<header class="qch"[\s\S]*?<\/header>/) || [""])[0];
  return toolList(header, /aria-controls="qch\w+">(\w+) <svg[\s\S]*?<ul class="qch-menu"[^>]*>([\s\S]*?)<\/ul>/g);
};
const footerTools = html => {
  const nav = (html.match(/<nav class="qcf-tools"[\s\S]*?<\/nav>/) || [""])[0];
  return toolList(nav, /<h2 class="qcf-heading">(\w+)<\/h2>\s*<ul class="qcf-list">([\s\S]*?)<\/ul>/g);
};

// Rotation of each page as a viewer applies it (includes an inherited /Rotate).
async function rotations(bytes) {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map(page => page.getRotation().angle);
}
// /Rotate set on each page itself (null when the page inherits it).
async function ownRotations(bytes) {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map(page => page.node.get(PDFName.of("Rotate"))?.asNumber() ?? null);
}
async function sizes(bytes) {
  const pdf = await PDFDocument.load(bytes);
  return pdf.getPages().map(page => { const { width, height } = page.getSize(); return [Math.round(width), Math.round(height)]; });
}

async function makePdf(pageSizes, prepare = () => {}) {
  const pdf = await PDFDocument.create();
  for (const size of pageSizes) pdf.addPage(size);
  await prepare(pdf);
  return Buffer.from(await pdf.save());
}
const PLAIN = [[200, 100], [300, 150], [400, 200]];

describe("Rotate PDF (Stage 4.4a)", { timeout: 300_000 }, () => {
  let base;
  let close;

  before(async () => { ({ base, close } = await startServer()); });
  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
  });

  describe("page, registration and vendored library", () => {
    it("every page with the shared header or footer lists the same tools, with Rotate PDF in Organize", () => {
      const pages = htmlFiles().map(file => ({ file: path.relative(ROOT, file), html: fs.readFileSync(file, "utf8") }));
      const withHeader = pages.filter(p => p.html.includes('<header class="qch"'));
      const withFooter = pages.filter(p => p.html.includes('<nav class="qcf-tools"'));
      assert.ok(withHeader.length >= 25, `found ${withHeader.length} pages with the shared header`);
      assert.deepEqual(withFooter.map(p => p.file), withHeader.map(p => p.file), "the same pages have the shared header and footer");
      const header = headerTools(withHeader[0].html);
      const footer = footerTools(withHeader[0].html);
      for (const p of withHeader) {
        assert.deepEqual(headerTools(p.html), header, `${p.file}: header menus`);
        assert.deepEqual(footerTools(p.html), footer, `${p.file}: footer tools`);
      }
      const organize = Object.fromEntries(header)["Organize"];
      assert.deepEqual(organize, [["/merge-pdf", "Merge PDF"], ["/split-pdf", "Split PDF"], ["/rotate-pdf", "Rotate PDF"], ["/organize-pdf", "Organize PDF"], ["/add-page-numbers", "Add Page Numbers"], ["/add-watermark", "Add Watermark"]]);
      assert.deepEqual(Object.fromEntries(footer)["Organize"], organize, "the footer lists the same Organize tools");
      // The header and the footer list the same tools, in the same groups.
      assert.deepEqual(footer.map(([g, links]) => [g, links.map(([href]) => href)]), header.map(([g, links]) => [g, links.map(([href]) => href)]));
    });

    it("the route, sitemap, homepage card and dashboard link are in place", async () => {
      const res = await fetch(base + "/rotate-pdf");
      assert.equal(res.status, 200);
      const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8");
      assert.equal((sitemap.match(/<loc>https:\/\/quickconvert\.online\/rotate-pdf<\/loc>/g) || []).length, 1);
      const home = await (await fetch(base + "/")).text();
      assert.match(home, /<a href="\/rotate-pdf" class="qhp-tool" data-tool data-keywords="[^"]+">/);
      const dashboard = fs.readFileSync(path.join(PUBLIC, "pages", "dashboard.html"), "utf8");
      assert.match(dashboard, /<li><a href="\/rotate-pdf"><i data-lucide="rotate-cw"><\/i> Rotate PDF<\/a><\/li>/);
    });

    it("has a title, description, canonical link, Open Graph tags and FAQ structured data", async () => {
      const html = await (await fetch(base + "/rotate-pdf")).text();
      assert.match(html, /<title>Rotate PDF Pages Online Free \| QuickConvert<\/title>/);
      const description = (html.match(/<meta name="description"\s+content="([^"]+)"/) || [])[1] || "";
      assert.ok(description.length >= 70 && description.length <= 160, `description length ${description.length}`);
      assert.match(description, /in your browser/);
      assert.match(html, /<link rel="canonical" href="https:\/\/quickconvert\.online\/rotate-pdf">/);
      for (const [property, value] of [["og:title", /Rotate PDF/], ["og:description", /not uploaded/], ["og:type", /^website$/],
        ["og:url", /^https:\/\/quickconvert\.online\/rotate-pdf$/], ["og:image", /^https:\/\/quickconvert\.online\/images\/share\/quickconvert-share-v1\.png$/]]) {
        const content = (html.match(new RegExp(`<meta property="${property}" content="([^"]+)">`)) || [])[1];
        assert.match(content || "", value, property);
      }
      const data = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
      const faq = data.find(d => d["@type"] === "FAQPage");
      assert.ok(faq && faq.mainEntity.length >= 3, "FAQPage structured data");
      // Every FAQ answer in the data is also shown on the page.
      for (const q of faq.mainEntity) assert.ok(html.includes(q.acceptedAnswer.text), `answer shown: ${q.name}`);
    });

    it("its copy is truthful: processed in the browser, nothing uploaded, rotation only; the script sends nothing", async () => {
      const html = await (await fetch(base + "/rotate-pdf")).text();
      const text = html.replace(/<head[\s\S]*?<\/head>/i, " ").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      assert.match(text, /Processed In your browser\. The PDF is not uploaded\./);
      assert.match(text, /Text, images and page size stay the same/);
      assert.match(text, /Encrypted or password-protected PDFs are refused/);
      // The tool's own copy (the main content, without links to other tools) claims nothing beyond rotation.
      const own = (html.match(/<main[\s\S]*?<\/main>/) || [""])[0].replace(/<a\b[\s\S]*?<\/a>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      assert.match(own, /Rotate every page or only the pages you choose/);
      for (const claim of [/compress/i, /convert(s|ed)? (it|your PDF) to/i, /OCR/, /never stored/i, /100% (secure|private)/i, /instantly/i]) {
        assert.doesNotMatch(own, claim, `no claim ${claim}`);
      }
      const script = fs.readFileSync(path.join(PUBLIC, "js", "tools", "rotatePdf.js"), "utf8");
      assert.doesNotMatch(script, /\bfetch\(|XMLHttpRequest|sendBeacon|\burl:\s*"|QCTools\.init\(/, "rotatePdf.js sends nothing to a server");
      assert.doesNotMatch(script, /ignoreEncryption\s*:/, "encrypted PDFs are never loaded (the option is never set)");
      assert.match(html, /<script src="\/js\/core\/pdfLibLoader\.js\?v=1"><\/script>\s*<script src="\/js\/tools\/rotatePdf\.js\?v=2"><\/script>/);
    });

    it("serves the same pdf-lib build as node_modules, with its licence, at the package.json version; no CDN", async () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
      const installed = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", "pdf-lib", "package.json"), "utf8")).version;
      assert.equal(installed, "1.17.1");
      assert.ok(pkg.dependencies["pdf-lib"].endsWith(installed), `package.json pdf-lib ${pkg.dependencies["pdf-lib"]}`);
      const lib = await fetch(base + "/vendor/pdf-lib/pdf-lib.min.js");
      assert.equal(lib.status, 200);
      assert.match(lib.headers.get("content-type"), /javascript/);
      const served = Buffer.from(await lib.arrayBuffer());
      assert.equal(sha256(served), sha256(fs.readFileSync(path.join(ROOT, "node_modules", "pdf-lib", "dist", "pdf-lib.min.js"))));
      const licence = await fetch(base + "/vendor/pdf-lib/LICENSE.md");
      assert.equal(licence.status, 200);
      assert.match(await licence.text(), /MIT License/);
      const csp = (await fetch(base + "/rotate-pdf")).headers.get("content-security-policy") || "";
      assert.match(csp, /script-src 'self'/);
      assert.doesNotMatch(csp, /unpkg|jsdelivr|cdnjs/);
    });
  });

  describe("in a real browser", { skip }, () => {
    let browser;
    let inputs;
    let downloads;

    before(async () => {
      inputs = fs.mkdtempSync(path.join(os.tmpdir(), "qc-rotate-inputs-"));
      downloads = fs.mkdtempSync(path.join(os.tmpdir(), "qc-rotate-downloads-"));
      const write = (name, data) => fs.writeFileSync(path.join(inputs, name), data);
      write("plain.pdf", await makePdf(PLAIN));
      // Already-rotated pages, including values that are not 0-359.
      write("turned.pdf", await makePdf(PLAIN, pdf => {
        [90, 450, -90].forEach((angle, i) => pdf.getPage(i).node.set(PDFName.of("Rotate"), PDFNumber.of(angle)));
      }));
      // /Rotate 90 set on the page tree only: every page inherits it.
      write("inherited.pdf", await makePdf(PLAIN, pdf => { pdf.catalog.Pages().set(PDFName.of("Rotate"), PDFNumber.of(90)); }));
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
      await browser.navigate(`${base}/rotate-pdf`);
      await browser.waitFor("document.readyState === 'complete' && !!window.QCTools && !!window.QCPdfLib && !!document.getElementById('fileInput')");
      await sleep(150);
    }
    async function choose(name) {
      const { root } = await browser.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
      await browser.send("DOM.setFileInputFiles", { nodeId, files: [path.join(inputs, name)] });
      await sleep(150);
    }
    const set = (id, value) => browser.evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    const status = () => browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return el && !el.hidden ? { kind: el.dataset.kind || "", text: el.textContent.trim() } : null; })()`);
    const submit = () => browser.evaluate(`document.querySelector("form button[type=submit]").click(), true`);
    const mark = () => browser.events.length;
    // Network requests made since `from`, other than blob: and data: URLs.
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
    async function rotate(file, { angle = "90", pages = "all", range = "" } = {}) {
      await open();
      await choose(file);
      await set("angle", angle);
      await set("rotatePages", pages);
      if (pages === "range") await set("pageRange", range);
      const from = mark();
      await submit();
      const out = await nextDownload();
      return { ...out, requests: requestsSince(from) };
    }
    // An error the page shows instead of a download.
    async function refusal(file, { pages = "all", range = "" } = {}) {
      await open();
      await choose(file);
      await set("rotatePages", pages);
      if (pages === "range") await set("pageRange", range);
      const before = browser.events.filter(e => e.method === "Browser.downloadWillBegin").length;
      await submit();
      await browser.waitFor(`document.querySelector(".qc-tool-status")?.dataset.kind === "error"`, 15_000, "an error is shown");
      await sleep(200);
      assert.equal(browser.events.filter(e => e.method === "Browser.downloadWillBegin").length, before, "no download");
      return (await status()).text;
    }

    it("rotates all pages 90° clockwise: page count and sizes unchanged, output named <name>-rotated.pdf, nothing sent", async () => {
      const out = await rotate("plain.pdf");
      assert.equal(out.name, "plain-rotated.pdf");
      assert.deepEqual(await rotations(out.bytes), [90, 90, 90]);
      assert.deepEqual(await sizes(out.bytes), PLAIN, "page sizes unchanged");
      assert.deepEqual(out.requests, [], "no request while rotating (no POST, nothing leaves the machine)");
      const facts = await browser.evaluate(`[...document.querySelectorAll(".qc-result-facts li")].map(li => li.textContent)`);
      assert.deepEqual(facts.slice(-1), ["All 3 pages were rotated 90° clockwise in your browser — nothing was uploaded"]);
    });

    it("rotates only the chosen pages: 180° on 1, 3 and 270° on 2-3", async () => {
      const half = await rotate("plain.pdf", { angle: "180", pages: "range", range: "1, 3" });
      assert.deepEqual(await rotations(half.bytes), [180, 0, 180]);
      assert.deepEqual(half.requests, []);
      const facts = await browser.evaluate(`[...document.querySelectorAll(".qc-result-facts li")].map(li => li.textContent)`);
      assert.deepEqual(facts.slice(-1), ["2 of 3 pages were rotated 180° in your browser — nothing was uploaded"]);
      const ccw = await rotate("plain.pdf", { angle: "270", pages: "range", range: "2-3" });
      assert.deepEqual(await rotations(ccw.bytes), [0, 270, 270]);
      assert.deepEqual(await sizes(ccw.bytes), PLAIN);
    });

    it("adds to an existing rotation and always writes 0, 90, 180 or 270", async () => {
      const out = await rotate("turned.pdf");
      // 90+90, 450+90 = 540, -90+90
      assert.deepEqual(await rotations(out.bytes), [180, 180, 0]);
      assert.deepEqual(await ownRotations(out.bytes), [180, 180, 0]);
    });

    it("handles a /Rotate inherited from the page tree", async () => {
      assert.deepEqual(await rotations(fs.readFileSync(path.join(inputs, "inherited.pdf"))), [90, 90, 90], "fixture: every page inherits 90");
      assert.deepEqual(await ownRotations(fs.readFileSync(path.join(inputs, "inherited.pdf"))), [null, null, null], "fixture: no page sets its own");
      const one = await rotate("inherited.pdf", { pages: "range", range: "2" });
      assert.deepEqual(await rotations(one.bytes), [90, 180, 90], "page 2 turned from its inherited 90; the others still show 90");
      assert.deepEqual(await ownRotations(one.bytes), [null, 180, null]);
      const all = await rotate("inherited.pdf", { angle: "270" });
      assert.deepEqual(await rotations(all.bytes), [0, 0, 0], "90 + 270 = 360 → 0");
      assert.deepEqual(await sizes(all.bytes), PLAIN);
    });

    it("refuses an encrypted PDF, a damaged file and a PDF over 300 pages, with clear messages", async () => {
      assert.equal(await refusal("encrypted.pdf"), "This PDF is encrypted or password-protected. Remove the protection and try again.");
      assert.equal(await refusal("damaged.pdf"), "This file is not a valid PDF or is damaged.");
      assert.equal(await refusal("long.pdf"), "This PDF has 301 pages. Rotate up to 300 pages at a time (use Split PDF first).");
    });

    it("checks the page range against the page count, with a clear message for each mistake", async () => {
      const cases = [
        ["", "Enter the pages to rotate, for example 1, 3-5."],
        ["4", "Page 4 does not exist. This PDF has 3 pages."],
        ["0", "Page 0 does not exist. This PDF has 3 pages."],
        ["1-9", "Page 9 does not exist. This PDF has 3 pages."],
        ["3-1", "\"3-1\" goes backwards. Write it as 1-3."],
        ["2-x", "\"2-x\" is not a page or a range. Use page numbers and ranges, for example 1, 3-5."],
        ["1,,2", "\",\" is not a page or a range. Use page numbers and ranges, for example 1, 3-5."],
        ["1-1000000000", "\"1-1000000000\" is not a page or a range. Use page numbers and ranges, for example 1, 3-5."]
      ];
      for (const [range, message] of cases) assert.equal(await refusal("plain.pdf", { pages: "range", range }), message, `range ${JSON.stringify(range)}`);
      // After a range mistake the file is still chosen, and a corrected range works.
      await set("pageRange", " 3 , 1 - 2 ");
      await submit();
      const out = await nextDownload();
      assert.deepEqual(await rotations(out.bytes), [90, 90, 90]);
    });

    it("shows the page-range field only for Selected pages, labelled and described", async () => {
      await open();
      const state = () => browser.evaluate(`(() => { const f = document.querySelector("[data-rotate-range]"); const i = document.getElementById("pageRange");
        return { hidden: f.hidden, shown: !!f.getClientRects().length, label: i.labels[0]?.querySelector("span").textContent, hint: document.getElementById(i.getAttribute("aria-describedby"))?.textContent }; })()`);
      assert.deepEqual(await state(), { hidden: true, shown: false, label: "Pages to rotate", hint: "Page numbers and ranges, separated by commas." });
      await set("rotatePages", "range");
      assert.equal((await state()).shown, true);
      await set("rotatePages", "all");
      assert.equal((await state()).shown, false);
    });

    it("works from the keyboard, with a visible focus ring, and announces the result in the live region", async () => {
      await open();
      await choose("plain.pdf");
      await browser.evaluate(`document.getElementById("angle").focus(), true`);
      const tab = async () => { for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }); await sleep(60); };
      const ring = () => browser.evaluate(`(() => { const a = document.activeElement; const s = getComputedStyle(a); return { id: a.id || a.textContent.trim(), visible: a.matches(":focus-visible") && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 }; })()`);
      await tab();
      assert.deepEqual(await ring(), { id: "rotatePages", visible: true });
      await tab();
      assert.deepEqual(await ring(), { id: "Rotate PDF", visible: true }, "the hidden range field is skipped");
      const from = mark();
      for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
      const out = await nextDownload();
      assert.deepEqual(await rotations(out.bytes), [90, 90, 90]);
      assert.deepEqual(requestsSince(from), []);
      const live = await browser.evaluate(`(() => { const el = document.querySelector(".qc-tool-status"); return [el.getAttribute("role"), el.getAttribute("aria-live"), el.dataset.kind, el.textContent.trim()]; })()`);
      assert.deepEqual(live.slice(0, 3), ["status", "polite", "success"]);
      assert.match(live[3], /plain-rotated\.pdf/);
    });

    for (const width of [360, 1280]) {
      it(`at ${width}px the form, with the range field shown, fits without horizontal overflow`, async () => {
        await open(width);
        await choose("plain.pdf");
        await set("rotatePages", "range");
        const m = await browser.evaluate(`(() => {
          const card = document.querySelector(".qtp-card").getBoundingClientRect();
          const out = [];
          for (const el of document.querySelectorAll("#convertForm select, #convertForm input:not([type=file]), #convertForm button, #convertForm .qc-file")) {
            const r = el.getBoundingClientRect();
            if (!r.width) continue;
            if (r.left < card.left - 0.5 || r.right > card.right + 0.5) out.push("outside the card: " + (el.id || el.className));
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
      assert.deepEqual(unexpected, [], "no other request tried to leave the machine");
      assert.ok(browser.blocked.every(url => !isLocal(url)));
    });
  });
});
