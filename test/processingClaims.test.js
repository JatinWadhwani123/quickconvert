// Phase 3 P0-5: tool pages must describe where files are processed truthfully.
// Eight tools upload the file to the server (their script posts it with QCTools to an
// API endpoint), so their visible text must not claim browser-side processing or that
// files are never stored. PDF → JPG / PNG really do run in the browser (pdf.js in
// pdfToImages.mjs, nothing uploaded), so their accurate wording must stay.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { startServer, ROOT } = require("./helpers");

const TOOLS = path.join(ROOT, "public", "js", "tools");
const SERVER_PAGES = {
  "/compress-image": "compressor.js",
  "/merge-pdf": "merger.js",
  "/image-to-pdf": "converter.js",
  "/split-pdf": "splitter.js",
  "/pdf-to-word": "pdfToWord.js",
  "/word-to-pdf": "wordToPdf.js",
  "/compress-pdf": "pdfCompressor.js"
};
const BROWSER_PAGES = {
  "/pdf-to-jpg": /Converted in your browser – the PDF is not uploaded/,
  "/pdf-to-png": /directly in your browser/
};
const FALSE_CLAIMS = [
  /all directly in your browser/i,
  /browser-based/i,
  /browser (merging|conversion)/i,
  /in your browser with secure processing/i,
  /no files (are )?stored/i,
  /never stored/i,
  /(never|not) (leave|uploaded)/i,
  /locally on your device/i
];

// The text a visitor reads: <head>, scripts, styles and tags removed.
const visibleText = html => html
  .replace(/<head[\s\S]*?<\/head>/i, " ")
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ");

describe("tool pages describe where files are processed truthfully", () => {
  let base;
  let close;
  const text = {};
  const html = {};

  before(async () => {
    ({ base, close } = await startServer());
    for (const page of [...Object.keys(SERVER_PAGES), ...Object.keys(BROWSER_PAGES)]) {
      const res = await fetch(base + page);
      assert.equal(res.status, 200, `${page} is served`);
      html[page] = await res.text();
      text[page] = visibleText(html[page]);
    }
  });

  after(async () => { await close?.(); });

  for (const [page, script] of Object.entries(SERVER_PAGES)) {
    it(`${page} uploads to the server, and its text makes no browser-only or never-stored claim`, () => {
      assert.match(html[page], new RegExp(`src="/js/tools/${script.replace(".", "\\.")}`), `${page} loads ${script}`);
      assert.doesNotMatch(html[page], /pdfToImages\.mjs/, `${page} does not use the in-browser PDF renderer`);
      const source = fs.readFileSync(path.join(TOOLS, script), "utf8");
      assert.match(source, /\burl:\s*"\/[^"]+"/, `${script} posts the file to a server endpoint`);
      for (const claim of FALSE_CLAIMS) assert.doesNotMatch(text[page], claim, `${page} still claims ${claim}`);
      assert.match(text[page], /Files are deleted after processing/, `${page} states what happens to uploaded files`);
    });
  }

  for (const [page, wording] of Object.entries(BROWSER_PAGES)) {
    it(`${page} really converts in the browser and keeps saying so`, () => {
      assert.match(html[page], /src="\/js\/tools\/pdfToImages\.mjs/, `${page} uses the in-browser PDF renderer`);
      const source = fs.readFileSync(path.join(TOOLS, "pdfToImages.mjs"), "utf8");
      assert.doesNotMatch(source, /\burl:\s*"\//, "pdfToImages.mjs posts nothing to the server");
      assert.match(text[page], wording);
      assert.doesNotMatch(text[page], /deleted after conversion|deleted automatically/i, `${page}: the PDF never reaches the server, so nothing is deleted there`);
    });
  }
});

// Phase 4 Stage 4.1: what Word → PDF and PDF → Word produce must be described
// truthfully, in the visible text and in the FAQ structured data. Without LibreOffice
// (the production runtime), Word → PDF uses QuickConvert's own renderer, which does
// not reproduce the exact Word layout and cannot convert .doc; PDF → Word extracts
// text only (no pictures, tables or OCR).
describe("Word → PDF and PDF → Word describe their output truthfully", () => {
  let base;
  let close;
  const page = {};

  before(async () => {
    ({ base, close } = await startServer());
    for (const route of ["/word-to-pdf", "/pdf-to-word"]) {
      const html = await (await fetch(base + route)).text();
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map(match => JSON.parse(match[1]))
        .filter(data => data["@type"] === "FAQPage")
        .flatMap(data => data.mainEntity.map(q => `${q.name} ${q.acceptedAnswer.text}`))
        .join(" ");
      const meta = (html.match(/<meta name="description"\s+content="([^"]*)"/) || [])[1] || "";
      page[route] = { html, text: visibleText(html), all: `${visibleText(html)} ${faq} ${meta}`, faq };
    }
  });

  after(async () => { await close?.(); });

  it("Word → PDF no longer promises Word's fonts and layout or .doc support", () => {
    const { all } = page["/word-to-pdf"];
    for (const claim of [/preserves fonts/i, /preserves? (document )?formatting/i, /without formatting issues/i,
      /DOC or DOCX/, /DOC and DOCX/, /high-quality/i, /professional-quality/i]) {
      assert.doesNotMatch(all, claim, `word-to-pdf still claims ${claim}`);
    }
  });

  it("Word → PDF states what is kept, what can differ, and that .doc is not supported", () => {
    const { text, faq, html } = page["/word-to-pdf"];
    assert.match(text, /lists, tables, line breaks and pictures are kept/);
    assert.match(text, /The exact Word layout is not/);
    assert.match(text, /Noto Sans font instead of the document’s own fonts/);
    assert.match(text, /Old \.doc files are not supported/);
    assert.match(faq, /Can I convert old \.doc files\? Not at the moment/);
    assert.match(faq, /Will formatting be preserved\? Partly\./);
    assert.match(html, /<input type="file" id="fileInput" accept="\.docx">/, "the picker offers .docx only");
  });

  it("PDF → Word no longer promises formatting, layout, accuracy or in-browser conversion", () => {
    const { all } = page["/pdf-to-word"];
    for (const claim of [/preserv(es|ing) formatting/i, /preserve layout/i, /fully editable/i,
      /works directly in your web browser/i, /convert accurately/i, /full editing control/i]) {
      assert.doesNotMatch(all, claim, `pdf-to-word still claims ${claim}`);
    }
  });

  it("PDF → Word states what is kept, what is not, and that OCR is not offered", () => {
    const { text, faq } = page["/pdf-to-word"];
    assert.match(text, /Pictures, tables, columns, fonts, colors and the exact position of text are not/);
    assert.match(text, /does not offer text recognition \(OCR\) yet/);
    assert.match(text, /the conversion runs on our server/);
    assert.match(faq, /Will my formatting be preserved\? Partly\./);
    assert.match(faq, /Can I convert scanned PDFs\? Only if the PDF has selectable text/);
  });
});

// Phase 4 Stage 4.1b: the homepage and the Word → PDF article must not promise .doc
// support or Word's exact fonts and layout from QuickConvert. The article keeps its
// URL and title as a general how-to: exact layout comes from Word's own Save as PDF.
describe("homepage and the Word → PDF article describe Word conversion truthfully", () => {
  let base;
  let close;
  const page = {};
  const ARTICLE = "/blog/convert-word-to-pdf-without-losing-formatting.html";

  before(async () => {
    ({ base, close } = await startServer());
    for (const route of ["/", ARTICLE]) {
      const res = await fetch(base + route);
      assert.equal(res.status, 200, `${route} is served`);
      const html = await res.text();
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map(match => JSON.parse(match[1]))
        .filter(data => data["@type"] === "FAQPage")
        .flatMap(data => data.mainEntity.map(q => `${q.name} ${q.acceptedAnswer.text}`))
        .join(" ");
      const meta = (html.match(/<meta name="description"\s+content="([^"]*)"/) || [])[1] || "";
      page[route] = { html, text: visibleText(html), all: `${visibleText(html)} ${faq} ${meta}`, faq };
    }
  });

  after(async () => { await close?.(); });

  it("the homepage offers DOCX only and promises no layout preservation", () => {
    const { text, faq, all } = page["/"];
    for (const claim of [/DOC (or|and) DOCX/, /Keep layout, fonts/i, /spacing intact/i]) {
      assert.doesNotMatch(all, claim, `the homepage still claims ${claim}`);
    }
    assert.match(text, /Convert DOCX files into shareable PDFs\./);
    const formats = "PDF, JPG, PNG, WebP and DOCX, depending on the tool. Old .doc files are not supported.";
    assert.ok(text.includes(formats), "visible FAQ answer");
    assert.ok(faq.includes(formats), "FAQ structured data answer");
  });

  it("the article keeps its title but no longer promises Word's layout from QuickConvert or .doc support", () => {
    const { html, all } = page[ARTICLE];
    assert.match(html, /<h1>How to Convert Word to PDF Without Losing Formatting<\/h1>/, "title kept (option a)");
    for (const claim of [/DOC or DOCX/, /output PDF preserves/i, /preserve layout, fonts/i, /<li>Preserves formatting<\/li>/,
      /Yes, if properly embedded during conversion/, /proper conversion maintains layout/i, /easy when using the correct method/i]) {
      assert.doesNotMatch(all, claim, `the article still claims ${claim}`);
    }
  });

  it("the article says DOCX only, what is kept, what can differ, and that Word's Save as PDF keeps exact layout", () => {
    const { text } = page[ARTICLE];
    assert.match(text, /QuickConvert converts \.docx files\. Old \.doc files are not supported/);
    assert.match(text, /lists, tables, line breaks and pictures/);
    assert.match(text, /the exact Word layout is not reproduced/);
    assert.match(text, /Noto Sans font instead of your document’s own fonts/);
    assert.match(text, /When the exact layout matters, use Save as PDF in Word/);
    assert.match(text, /uploaded to our server for conversion and deleted after processing/);
  });
});

// Stage 5.4a-2: articles about server-processed tools must not describe them as browser-based or instant,
// and the two expanded guides say where the file goes.
describe("articles about server-processed tools describe processing truthfully", () => {
  let base;
  let close;
  const text = {};
  const ARTICLES = {
    "/blog/compress-pdf-without-losing-quality.html": /Compress PDF runs on our server: your file is uploaded, compressed and then deleted automatically after processing\./,
    "/blog/how-to-merge-pdf-files-online.html": /Merge PDF runs on our server\. Your files are uploaded, merged and then deleted automatically after processing\./,
    "/blog/how-to-compress-pdf-for-email.html": /Compress PDF runs on our server\. Your PDF is uploaded, compressed and then deleted automatically after processing\./
  };

  before(async () => {
    ({ base, close } = await startServer());
    for (const page of [...Object.keys(ARTICLES), "/pdf-to-jpg"]) {
      const res = await fetch(base + page);
      assert.equal(res.status, 200, `${page} is served`);
      text[page] = visibleText(await res.text());
    }
  });

  after(async () => { await close?.(); });

  it("no false browser or instant claims, and the expanded guides name server processing", () => {
    for (const [page, statement] of Object.entries(ARTICLES)) {
      for (const claim of [...FALSE_CLAIMS, /\binstant(ly)?\b/i]) assert.doesNotMatch(text[page], claim, `${page}: ${claim}`);
      if (statement) assert.match(text[page], statement, `${page}: says where the file is processed`);
    }
  });

  it("PDF to JPG makes no absolute security claim", () => {
    assert.doesNotMatch(text["/pdf-to-jpg"], /100% secure/i);
    assert.match(text["/pdf-to-jpg"], /✔ Free, and no account needed/);
  });
});

// Stage 6.1: processing, limit and number claims are checked against the code. Where a tool
// runs is read from the script its page loads: a server tool posts to an upload route of
// routes/toolRoutes.js; a browser tool names no such route and sends no request itself.
describe("Home and About name every tool under the place it really runs", () => {
  const TOOL_PAGES = {
    "Image to PDF": "/image-to-pdf", "Word to PDF": "/word-to-pdf", "PDF to Word": "/pdf-to-word",
    "Compress PDF": "/compress-pdf", "Compress Image": "/compress-image", "Image Resizer": "/image-resizer",
    "Merge PDF": "/merge-pdf", "Split PDF": "/split-pdf", "PDF to JPG": "/pdf-to-jpg", "PDF to PNG": "/pdf-to-png",
    "Rotate PDF": "/rotate-pdf", "Organize PDF": "/organize-pdf", "Add Page Numbers": "/add-page-numbers",
    "Add Watermark": "/add-watermark", "Compress Image to 20 KB, 50 KB and 100 KB": "/compress-image-to-20kb"
  };
  const uploadRoutes = [...fs.readFileSync(path.join(ROOT, "routes", "toolRoutes.js"), "utf8")
    .matchAll(/router\.post\((\[[^\]]*\]|"[^"]*")/g)].flatMap(m => [...m[1].matchAll(/"([^"]+)"/g)].map(r => r[1]));
  const decode = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const named = sentence => Object.keys(TOOL_PAGES)
    .filter(label => label === "Compress Image" ? /Compress Image(?! to)/.test(sentence) : sentence.includes(label)).sort();

  const runsIn = { server: [], browser: [] };
  let base;
  let close;

  function placeOf(html, page) {
    const scripts = [...html.matchAll(/src="\/js\/tools\/([\w.]+)/g)].map(m => m[1]);
    assert.equal(scripts.length, 1, `${page} loads one tool script`);
    const source = fs.readFileSync(path.join(TOOLS, scripts[0]), "utf8");
    const url = (source.match(/\burl:\s*"(\/[^"]+)"/) || [])[1];
    if (url) {
      assert.ok(uploadRoutes.includes(url), `${page} posts to ${url}, an upload route`);
      return "server";
    }
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|sendBeacon|QCTools\.(send|init)\(/, `${page}: ${scripts[0]} sends nothing`);
    return "browser";
  }

  before(async () => {
    ({ base, close } = await startServer());
    for (const [label, page] of Object.entries(TOOL_PAGES)) {
      const res = await fetch(base + page);
      assert.equal(res.status, 200, page);
      runsIn[placeOf(await res.text(), page)].push(label);
    }
    runsIn.server.sort();
    runsIn.browser.sort();
  });

  after(async () => { await close?.(); });

  it("both groups are found, and the duplicate pages run where their main page does", async () => {
    assert.equal(runsIn.server.length, 8, runsIn.server.join(", "));
    assert.equal(runsIn.browser.length, 7, runsIn.browser.join(", "));
    for (const [page, place] of [["/compress-image-to-50kb", "browser"], ["/compress-image-to-100kb", "browser"]]) {
      assert.equal(placeOf(await (await fetch(base + page)).text(), page), place, page);
    }
  });

  for (const page of ["/", "/about"]) {
    it(`${page} lists exactly the server tools as uploading and the browser tools as not uploading`, async () => {
      const html = await (await fetch(base + page)).text();
      const faq = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]))
        .filter(d => d["@type"] === "FAQPage").flatMap(d => d.mainEntity.map(q => q.acceptedAnswer.text)).join(" ");
      const blocks = html.replace(/<head[\s\S]*?<\/head>/i, "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
        .replace(/<\/(p|li|h\d|div)>/gi, ". ").replace(/<[^>]+>/g, " ");
      const sentences = decode(`${blocks} ${faq}`).replace(/\s+/g, " ").split(/(?<=\.)\s/);
      const server = sentences.filter(s => /upload your files to our server, which/.test(s));
      const browser = sentences.filter(s => /so those files are not uploaded|Tools that run in your browser:/.test(s));
      const expected = page === "/" ? [3, 3] : [1, 1]; // Home: card, FAQ and FAQ data; About: text
      assert.deepEqual([server.length, browser.length], expected, `${page}: statements found`);
      for (const s of server) assert.deepEqual(named(s), runsIn.server, s);
      for (const s of browser) assert.deepEqual(named(s), runsIn.browser, s);
      assert.doesNotMatch(sentences.join(" "), /every tool except|the other tools (upload|process)/i);
    });
  }
});

describe("sitemap pages: limits match the code, and withdrawn claims stay out", () => {
  // The production defaults: the test server itself runs with smaller limits (test/helpers.js).
  const envSource = fs.readFileSync(path.join(ROOT, "config", "env.js"), "utf8");
  const limit = name => Number(envSource.match(new RegExp(`${name}: .*default\\((\\d+)\\)`))[1]);
  const pages = {};
  let close;

  before(async () => {
    let base;
    ({ base, close } = await startServer());
    const sitemap = fs.readFileSync(path.join(ROOT, "public", "sitemap.xml"), "utf8");
    for (const [, url] of sitemap.matchAll(/<loc>https:\/\/quickconvert\.online([^<]*)<\/loc>/g)) {
      const res = await fetch(base + url);
      assert.equal(res.status, 200, url);
      pages[url] = await res.text();
    }
    assert.ok(Object.keys(pages).length > 20);
  });

  after(async () => { await close?.(); });

  it("a tool's \"up to N MB / pages / files\" is the enforced limit", () => {
    let checked = 0;
    for (const [url, html] of Object.entries(pages)) {
      const text = visibleText(html);
      for (const [, n] of text.matchAll(/up to (\d+) MB(?! (?:in total )?per email)/gi)) { checked += 1; assert.equal(Number(n), limit("MAX_UPLOAD_MB"), `${url}: up to ${n} MB`); }
      for (const [, n] of text.matchAll(/up to (\d+) (?:PDF )?(?:files|images)/gi)) { checked += 1; assert.equal(Number(n), limit("MAX_UPLOAD_FILES"), `${url}: up to ${n} files`); }
      for (const [, n] of text.matchAll(/(?<!comfortably under )\b(\d+) MB (?:in total\.|per conversion in total)/gi)) { // "comfortably under": Gmail's own limit
        checked += 1; assert.equal(Number(n), limit("MAX_TOTAL_UPLOAD_MB"), `${url}: ${n} MB in total`);
      }
    }
    assert.ok(checked >= 15, `${checked} limit statements checked`);
    for (const script of ["pdfToImages.mjs", "rotatePdf.js", "organizePdf.js", "pageNumbers.js", "watermark.js"]) {
      const max = Number((fs.readFileSync(path.join(TOOLS, script), "utf8").match(/MAX_PAGES = (\d+)/) || [])[1]);
      const users = Object.entries(pages).filter(([, html]) => html.includes(`/js/tools/${script}`));
      assert.ok(users.length, script);
      for (const [url, html] of users) for (const [, n] of visibleText(html).matchAll(/up to (\d+) pages/gi)) assert.equal(Number(n), max, url);
    }
  });

  // Compress PDF uses Ghostscript when the host has it (Render's native runtimes do), else its own
  // image recompression. Ghostscript writes a new PDF (fonts are stored again) and lowers images to
  // a DPI, not to a pixel size, so neither "text is not changed" nor pixel sizes hold for both.
  it("what compression keeps is described so that it is true with and without Ghostscript", () => {
    const source = fs.readFileSync(path.join(ROOT, "services", "processors", "pdf.js"), "utf8");
    assert.match(source, /compressWithGhostscript\(input\.path, workDir, level\)/, "both paths still exist");
    const compressPages = ["/compress-pdf", "/pdf-tools-guide.html",
      "/blog/how-to-compress-pdf-for-email.html", "/blog/compress-pdf-without-losing-quality.html"];
    for (const url of compressPages) {
      const text = visibleText(pages[url]);
      for (const claim of [/(text|fonts|graphics|drawings)[^.]{0,60}(not changed|unchanged|kept as (it is|they are))/i, /text does not change/i, /\d,\d00 pixels/]) {
        assert.doesNotMatch(text, claim, `${url}: ${claim}`);
      }
    }
  });

  it("no page brings back a withdrawn claim, in its text, descriptions or structured data", () => {
    for (const [url, html] of Object.entries(pages)) {
      for (const claim of [/transparent PNG images/i, /process will begin automatically/i, /automatically optimizes the file/i,
        /30\s?%?\s?(–|-|to)\s?70\s?%/, /removing unnecessary metadata|compressing fonts|eliminating duplicate data/i, /every tool except/i]) {
        assert.doesNotMatch(html, claim, `${url}: ${claim}`);
      }
    }
    assert.doesNotMatch(visibleText(pages["/pdf-to-png"]), /upload your PDF|removed after conversion|store or share your files/i);
  });

  // Stage 6.2: what happens to each image format and to large photos, against the code.
  it("large photos: the 16 and 60 megapixel statements match the limits in the browser and on the server", () => {
    const browser = fs.readFileSync(path.join(ROOT, "public", "js", "core", "imageDownscale.js"), "utf8");
    const server = fs.readFileSync(path.join(ROOT, "services", "processors", "image.js"), "utf8");
    assert.match(browser, /const MAX_PIXELS = 16_000_000;/);
    assert.match(browser, /const SERVER_MAX_PIXELS = 60_000_000;/);
    assert.match(server, /const MAX_INPUT_PIXELS = 60_000_000;/);
    // "normally": a device with little memory or an older browser sends the original.
    assert.match(browser, /if \(lowMemory\(\)\) return \{ file, fallback: "low-memory" \}/);
    const rule = "Over 16 megapixels: normally reduced to 16 megapixels in your browser before upload, and you are told when this happens. Over 60 megapixels: not accepted.";
    for (const url of ["/image-to-pdf", "/compress-image"]) assert.ok(visibleText(pages[url]).includes(rule), url);
    assert.ok(visibleText(pages["/"]).includes("Photos over 16 megapixels are normally reduced to 16 megapixels in your browser first."));
    for (const [url, html] of Object.entries(pages)) {
      assert.doesNotMatch(html, /over 16 megapixels(:| are) reduced/i, url);
      if (/over 16 megapixels/i.test(html)) assert.ok(html.includes("/js/core/imageDownscale.js"), `${url}: uses the downscaler`);
    }
  });

  it("Image to PDF: upright JPGs are embedded as they are, sideways ones are turned, WebP becomes JPG or PNG", async () => {
    const text = visibleText(pages["/image-to-pdf"]);
    for (const statement of [
      "A JPG that is already upright and no larger than 16 megapixels normally goes into the PDF without being saved again. A photo that your phone stored sideways is turned upright and saved again at high quality.",
      "A PNG of up to 16 megapixels stays in a lossless format",
      "It becomes a high-quality JPG, or a PNG if it has transparent areas."
    ]) assert.ok(text.includes(statement), statement);
    for (const [url, html] of Object.entries(pages)) {
      for (const claim of [/most JPG photos/i, /PNG:?(<\/strong>)? stays lossless/i, /keeps every image as it is/i]) assert.doesNotMatch(html, claim, `${url}: ${claim}`);
    }

    const sharp = require("sharp");
    const { PDFDocument } = require("pdf-lib");
    const { imagesToPdf } = require("../services/processors/image");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const base = channels => sharp({ create: { width: 60, height: 40, channels, background: channels === 4 ? { r: 200, g: 40, b: 40, alpha: 0.5 } : "#c82828" } });
      const convert = async (name, data) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, data);
        const out = fs.readFileSync((await imagesToPdf({ inputs: [{ path: file, originalName: name }], options: {}, workDir: dir })).path);
        const { width, height } = (await PDFDocument.load(out)).getPage(0).getSize();
        return { out, size: [width, height], jpg: out.includes("/DCTDecode") };
      };
      const upright = await base(3).jpeg().toBuffer();
      let r = await convert("upright.jpg", upright);
      assert.ok(r.out.includes(upright), "the JPG's own bytes are in the PDF");
      const sideways = await base(3).jpeg().withMetadata({ orientation: 6 }).toBuffer();
      r = await convert("sideways.jpg", sideways);
      assert.ok(!r.out.includes(sideways) && r.jpg, "saved again as JPG");
      assert.deepEqual(r.size, [40, 60], "turned upright");
      assert.equal((await convert("a.png", await base(3).png().toBuffer())).jpg, false, "PNG does not become JPG");
      assert.equal((await convert("opaque.webp", await base(3).webp().toBuffer())).jpg, true, "WebP becomes JPG");
      assert.equal((await convert("clear.webp", await base(4).webp().toBuffer())).jpg, false, "WebP with transparency does not");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the merged pages do not repeat the old pages' unmeasured claims", () => {
    for (const url of ["/image-to-pdf", "/compress-pdf", "/blog/how-to-compress-pdf-for-email.html"]) {
      for (const claim of [/is often enough/i, /a few pages can reach/i, /government portals/i, /nearly identical/i, /in seconds|a few seconds/i, /attachments are often preferred/i, /guaranteed(?<!not guaranteed)/i]) {
        assert.doesNotMatch(pages[url], claim, `${url}: ${claim}`);
      }
    }
  });

  // Stage 6.3: the comparison table of the tools guide, against the code.
  it("the guide's table lists every tool page once, with where it runs and its real limits", () => {
    const source = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
    const number = (text, re) => { const m = text.match(re); assert.ok(m, String(re)); return Number(m[1].replace(/_/g, "")); };
    const mb = limit("MAX_UPLOAD_MB");
    const many = `${mb} MB each, ${limit("MAX_TOTAL_UPLOAD_MB")} MB together`;
    const image = source("services", "processors", "image.js");
    const inputMp = number(image, /const MAX_INPUT_PIXELS = ([\d_]+);/) / 1e6;
    const outputMp = number(image, /const MAX_OUTPUT_PIXELS = ([\d_]+);/) / 1e6;
    const target = source("public", "js", "tools", "imageToTarget.js");
    const targetMp = number(target, /maxPixels: ([\d_]+),/) / 1e6;
    assert.equal(number(target, /maxFileBytes: (\d+) \* 1024 \* 1024/), mb);
    const parts = number(source("services", "processors", "pdf.js"), /const MAX_SPLIT_OUTPUTS = (\d+);/);
    const chars = number(source("public", "js", "tools", "watermark.js"), /const MAX_CHARS = (\d+);/);
    const browserPdf = script => {
      const js = source("public", "js", "tools", script);
      assert.doesNotMatch(js, /maxFileBytes/, `${script}: no file size limit to mention`);
      return `One PDF, up to ${number(js, /const MAX_PAGES = (\d+);/)} pages`;
    };
    const expected = {
      "/image-to-pdf": `Up to ${limit("MAX_UPLOAD_FILES")} images; ${many}`,
      "/word-to-pdf": `One DOCX file, up to ${mb} MB`,
      "/pdf-to-word": `One PDF, up to ${mb} MB; keeps the text only`,
      "/pdf-to-jpg": browserPdf("pdfToImages.mjs"),
      "/pdf-to-png": browserPdf("pdfToImages.mjs"),
      "/compress-pdf": `One PDF, up to ${mb} MB`,
      "/compress-image": `One image, up to ${mb} MB and ${inputMp} megapixels`,
      "/compress-image-to-20kb": `One image, up to ${mb} MB and ${targetMp} megapixels`,
      "/compress-image-to-50kb": `One image, up to ${mb} MB and ${targetMp} megapixels`,
      "/compress-image-to-100kb": `One image, up to ${mb} MB and ${targetMp} megapixels`,
      "/image-resizer": `One image, up to ${mb} MB; the result can have up to ${outputMp} megapixels`,
      "/merge-pdf": `Up to ${limit("MAX_UPLOAD_FILES")} PDFs; ${many}`,
      "/split-pdf": `One PDF, up to ${mb} MB; at most ${parts} parts`,
      "/organize-pdf": browserPdf("organizePdf.js"),
      "/rotate-pdf": browserPdf("rotatePdf.js"),
      "/add-page-numbers": browserPdf("pageNumbers.js"),
      "/add-watermark": `${browserPdf("watermark.js")}; text up to ${chars} characters`
    };
    const toolPages = Object.keys(pages).filter(url => /src="\/js\/tools\//.test(pages[url])).sort();
    assert.deepEqual(Object.keys(expected).sort(), toolPages, "every tool page in the sitemap");
    const shown = {};
    for (const [, row] of pages["/pdf-tools-guide.html"].match(/<tbody[\s\S]*?<\/tbody>/)[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1]);
      assert.equal(cells.length, 3, row);
      for (const [, href] of cells[0].matchAll(/href="([^"]+)"/g)) {
        assert.ok(!(href in shown), `${href} is listed once`);
        shown[href] = cells[2];
        const script = fs.readFileSync(path.join(TOOLS, pages[href].match(/src="\/js\/tools\/([\w.]+)/)[1]), "utf8");
        assert.equal(cells[1], /\burl:\s*"\//.test(script) ? "Our server" : "Your browser", href);
      }
    }
    assert.deepEqual(shown, expected);
  });

  it("About and Contact: the founder data matches the page, the message limit matches the code, no address is published", () => {
    const about = pages["/about"];
    const data = JSON.parse(about.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(data["@type"], "AboutPage");
    assert.deepEqual(data.mainEntity.founder, { "@type": "Person", name: "Jatin Wadhwani", jobTitle: "Software developer", image: "https://quickconvert.online/images/founder-240.jpg" });
    assert.match(about, /<h3 class="founder-role[^"]*">Jatin Wadhwani, founder and software developer<\/h3>/);
    assert.match(about, /<img src="\/images\/founder-240\.jpg" alt="Jatin Wadhwani"/);
    const max = Number(fs.readFileSync(path.join(ROOT, "routes", "contact.js"), "utf8").match(/message: z\.string\(\)\.trim\(\)\.min\(1\)\.max\((\d+)\)/)[1]);
    assert.ok(visibleText(pages["/contact"]).includes(`up to ${max.toLocaleString("en-US")} characters`));
    for (const [url, html] of Object.entries(pages)) {
      assert.doesNotMatch(html, /How to Compress PDF for Email|Complete Guide to PDF Tools/, `${url}: old names`);
      // No support address until it is confirmed to receive mail.
      if (url === "/about" || url === "/contact") assert.doesNotMatch(html, /[\w.+-]+@[\w-]+\.[a-z]{2,}|mailto:/i, `${url}: no email address`);
    }
  });

  // Stage 6.4: speed and quality promises that were never measured. Every sitemap page is checked,
  // including its descriptions and structured data. DEFERRED lists pages whose text is fixed in a
  // later step; it is empty because no sitemap page uses these words any more.
  it("no page promises unmeasured speed or quality", () => {
    const BANNED = [/\binstant(ly)?\b/i, /lightning/i, /in seconds/i, /a few seconds/i, /noticeable quality loss/i, /100% free/i, /SEO rankings/i,
      /rank higher/i, /better rankings/i, /quickest/i, /prevents editing/i]; // the last four: Stage 6.6
    const DEFERRED = {};
    for (const [url, html] of Object.entries(pages)) {
      for (const claim of BANNED) if (!(DEFERRED[url] || []).some(d => String(d) === String(claim))) assert.doesNotMatch(html, claim, `${url}: ${claim}`);
    }
  });

  it("Image Resizer: what the page says about modes, limits, EXIF, PNG colors and transparency is what the code does", async () => {
    const text = visibleText(pages["/image-resizer"]);
    for (const statement of ["Details stored in the photo file, such as the camera model and location (EXIF data), are not kept.",
      "a PNG is saved with at most 256 colors", "PNG transparency is kept.", "A photo that your phone stored sideways is turned upright first",
      "Width and height up to 10,000 pixels each", "A result of up to 40 megapixels", "A percentage from 1 to 400", "A 4000 × 3000 photo fitted inside 800 × 800 becomes 800 × 600."]) {
      assert.ok(text.includes(statement), statement);
    }
    const sharp = require("sharp");
    const { resizeImage } = require("../services/processors/image");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const resize = async (name, data, options) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, data);
        const out = await resizeImage({ inputs: [{ path: file, originalName: name }], options, workDir: dir });
        return { out, meta: await sharp(out.path).metadata(), file: out.path };
      };
      const sideways = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#3a7" } }).jpeg()
        .withExif({ IFD0: { Make: "TestCam" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "10/1 0/1 0/1" } }).withMetadata({ orientation: 6 }).toBuffer();
      assert.ok((await sharp(sideways).metadata()).exif, "the test photo has EXIF data");
      let r = await resize("photo.jpg", sideways, { mode: "fit", width: "200" });
      assert.deepEqual([r.meta.format, r.meta.width, r.meta.height, r.meta.exif, r.meta.orientation], ["jpeg", 200, 267, undefined, undefined], "upright, no EXIF");
      assert.equal(r.out.filename, "photo-200x267.jpg");
      const photo = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: "#888" } }).jpeg().toBuffer();
      r = await resize("big.jpg", photo, { mode: "fit", width: "800", height: "800" });
      assert.deepEqual([r.meta.width, r.meta.height], [800, 600]);
      const w = 300, h = 200, raw = Buffer.alloc(w * h * 3);
      for (let i = 0; i < w * h; i += 1) { raw[i * 3] = i % 251; raw[i * 3 + 1] = (i * 7) % 253; raw[i * 3 + 2] = (i * 13) % 255; }
      r = await resize("many.png", await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer(), { mode: "percent", percent: "100" });
      const pixels = await sharp(r.file).ensureAlpha().raw().toBuffer();
      const colors = new Set();
      for (let i = 0; i < pixels.length; i += 4) colors.add(pixels.readUInt32LE(i));
      assert.equal(r.meta.format, "png");
      assert.ok(colors.size <= 256, `${colors.size} colors`);
      r = await resize("clear.png", await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer(), { mode: "fit", width: "100" });
      assert.equal(r.meta.hasAlpha, true, "PNG transparency is kept");
      r = await resize("w.webp", await sharp({ create: { width: 200, height: 100, channels: 3, background: "#123" } }).webp().toBuffer(), { mode: "percent", percent: "50" });
      assert.equal(r.meta.format, "webp", "the format stays the same");
      const refused = async options => resize("photo.jpg", sideways, options).then(() => null, err => err.message);
      assert.match(await refused({ mode: "exact", width: "100" }), /need both width and height/);
      assert.match(await refused({ mode: "fit", width: "10001" }), /between 1 and 10000/);
      assert.match(await refused({ mode: "fit", width: "9000", height: "9000" }), /under 40 megapixels/);
      assert.match(await refused({ mode: "percent", percent: "401" }), /between 1 and 400/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Merge and Split: what the pages say is kept, dropped, ordered and named is what the code does", async () => {
    const merge = visibleText(pages["/merge-pdf"]), split = visibleText(pages["/split-pdf"]);
    assert.ok(merge.includes("The merged PDF does not keep the bookmarks or the document title of the original files. Form fields can no longer be filled in"));
    assert.ok(merge.includes("Every page is copied as it is, with its own size and orientation"));
    assert.ok(merge.includes("Up to 2,000 pages in each PDF, and 3,000 pages in the merged PDF"));
    for (const statement of ["They are saved together in one PDF, in page order. A page entered twice appears once.", "Ranges may overlap.",
      "a 10-page PDF split every 4 pages gives pages 1-4, 5-8 and 9-10.", "report-pages-1-3.pdf", "report-extracted.pdf", "At most 500 new PDFs from one split"]) {
      assert.ok(split.includes(statement), statement);
    }
    const pdfSource = fs.readFileSync(path.join(ROOT, "services", "processors", "pdf.js"), "utf8");
    assert.match(pdfSource, /const MAX_MERGED_PAGES = 3000;/);
    assert.match(pdfSource, /const MAX_SPLIT_OUTPUTS = 500;/);
    assert.match(fs.readFileSync(path.join(ROOT, "services", "processors", "common.js"), "utf8"), /const MAX_PDF_PAGES = 2000;/);

    const { PDFDocument, PDFName, PDFString, PDFArray } = require("pdf-lib");
    const { mergePdf, splitPdf } = require("../services/processors/pdf");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      // Page i is (500 + i) points wide, so the order of the pages can be read back.
      const make = async (name, count, { extras = false, landscape = false } = {}) => {
        const doc = await PDFDocument.create();
        doc.setTitle(name);
        for (let i = 1; i <= count; i += 1) {
          const page = doc.addPage(landscape ? [842, 595] : [500 + i, 800]);
          const link = doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [50, 600, 200, 620], A: { S: "URI", URI: PDFString.of("https://example.com") } });
          page.node.set(PDFName.of("Annots"), doc.context.obj([doc.context.register(link)]));
        }
        if (extras) {
          const field = doc.getForm().createTextField("name");
          field.addToPage(doc.getPage(0), { x: 50, y: 500, width: 200, height: 20 });
          const item = doc.context.register(doc.context.obj({ Title: PDFString.of("Chapter 1"), Dest: [doc.getPage(0).ref, "Fit"] }));
          const outline = doc.context.register(doc.context.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }));
          doc.context.lookup(item).set(PDFName.of("Parent"), outline);
          doc.catalog.set(PDFName.of("Outlines"), outline);
        }
        const file = path.join(dir, name + ".pdf");
        fs.writeFileSync(file, await doc.save());
        return { path: file, originalName: name + ".pdf" };
      };
      const load = async file => PDFDocument.load(fs.readFileSync(file));
      const a = await make("a", 2, { extras: true }), b = await make("b", 1, { landscape: true });
      assert.equal((await load(a.path)).getForm().getFields().length, 1, "the test PDF has a form field");
      const merged = await mergePdf({ inputs: [a, b], workDir: dir });
      const m = await load(merged.path);
      assert.equal(merged.filename, "merged.pdf");
      assert.deepEqual(m.getPages().map(p => [p.getWidth(), p.getHeight()]), [[501, 800], [502, 800], [842, 595]], "sizes and orientation kept, in order");
      assert.ok(m.getPages().every(p => p.node.lookup(PDFName.of("Annots"), PDFArray)?.size() >= 1), "links kept");
      assert.equal(m.getTitle(), undefined, "no title");
      assert.equal(m.catalog.get(PDFName.of("Outlines")), undefined, "no bookmarks");
      assert.equal(m.getForm().getFields().length, 0, "no working form fields");

      const report = await make("report", 10, { extras: true });
      const widths = async out => (await load(out.path)).getPages().map(p => p.getWidth() - 500);
      let out = await splitPdf({ inputs: [report], options: { mode: "extract", pages: "5,2-3,2" }, workDir: dir });
      assert.equal(out.filename, "report-extracted.pdf");
      assert.deepEqual(await widths(out), [2, 3, 5], "page order, each page once");
      const s = await load(out.path);
      assert.equal(s.getTitle(), undefined, "no title");
      assert.equal(s.catalog.get(PDFName.of("Outlines")), undefined, "no bookmarks");
      const names = async result => [...new Set([...fs.readFileSync(result.path).toString("latin1").matchAll(/report-pages-[\d-]+\.pdf/g)].map(x => x[0]))];
      out = await splitPdf({ inputs: [report], options: { mode: "ranges", pages: "1-3,3-4" }, workDir: dir });
      assert.equal(out.filename, "report-split.zip");
      assert.deepEqual(await names(out), ["report-pages-1-3.pdf", "report-pages-3-4.pdf"], "overlapping ranges are allowed");
      out = await splitPdf({ inputs: [report], options: { mode: "every", every: "4" }, workDir: dir });
      assert.deepEqual(await names(out), ["report-pages-1-4.pdf", "report-pages-5-8.pdf", "report-pages-9-10.pdf"]);
      out = await splitPdf({ inputs: [report], options: { mode: "ranges", pages: "1-3" }, workDir: dir });
      assert.equal(out.filename, "report-pages-1-3.pdf", "a single range is one PDF");
      const refused = async options => splitPdf({ inputs: [report], options, workDir: dir }).then(() => null, err => err.message);
      for (const [options, message] of [[{ mode: "extract", pages: "11" }, "Page selection must be between 1 and"], [{ mode: "extract", pages: "3-1" }, "Page range start must be before the end."],
        [{ mode: "extract", pages: "page 2" }, "Use page numbers like 1,3-5."]]) {
        const error = await refused(options);
        assert.ok(error?.startsWith(message), error);
        assert.ok(split.includes(message.replace(/ and$/, " and …")) || split.includes(message), `the page names: ${message}`);
      }
      assert.deepEqual(await widths(await splitPdf({ inputs: [report], options: { mode: "extract", pages: " 2 , 4 " }, workDir: dir })), [2, 4], "spaces are ignored");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PDF to PNG: the quality options, page limit and 16 megapixel cap match the code", () => {
    const source = fs.readFileSync(path.join(TOOLS, "pdfToImages.mjs"), "utf8");
    assert.match(source, /const MAX_PIXELS = 16_000_000;/);
    const html = pages["/pdf-to-png"], text = visibleText(html);
    const options = [...html.match(/<select id="scale">([\s\S]*?)<\/select>/)[1].matchAll(/<option value="([\d.]+)"[^>]*>[^(]*\((\d+) DPI\)<\/option>/g)];
    assert.deepEqual(options.map(o => [Math.round(Number(o[1]) * 72), Number(o[2])]), [[100, 100], [144, 144], [300, 300]], "72 points per inch × scale");
    for (const statement of ["Standard (100 DPI)", "High (144 DPI)", "Print (300 DPI)", "each image stays under 16 megapixels", "up to 300 pages", "transparent areas in the PDF become white"]) {
      assert.ok(text.includes(statement), statement);
    }
  });

  // Stage 6.5: Compress Image, Rotate PDF, Word to PDF and Compress Image to 100 KB, checked against the code.
  it("Compress Image: what the page says about EXIF, 256-color PNGs, transparency and returned originals is what the code does", async () => {
    const text = visibleText(pages["/compress-image"]);
    for (const statement of ["Details stored in the photo file, such as the camera model and location (EXIF data), are not kept.",
      "A PNG is saved with at most 256 colors, at every quality setting.", "Transparency is kept when the result is PNG or WebP.",
      "transparent areas become white when you choose JPG", "you get your original file back unchanged", "That file still contains its original details, such as the camera model.",
      "the new file is returned even when it is larger than the original", "It starts at 70.", "photo-compressed.jpg"]) {
      assert.ok(text.includes(statement), statement);
    }
    for (const message of ["Quality must be a whole number between 10 and 95.", "Supported image formats are JPG, PNG and WebP.",
      "The image could not be read. It may be damaged or incomplete.", "Image dimensions are too large to process.",
      "This image is already well optimized. The original file was returned unchanged."]) {
      assert.ok(fs.readFileSync(path.join(ROOT, "services", "processors", "image.js"), "utf8").includes(message), message);
    }
    assert.match(pages["/compress-image"], /<input type="range" id="quality" min="10" max="95" value="70">/);
    const sharp = require("sharp");
    const { compressImage } = require("../services/processors/image");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const run = async (name, data, options) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, data);
        const out = await compressImage({ inputs: [{ path: file, originalName: name, size: data.length }], options, workDir: dir });
        const bytes = fs.readFileSync(out.path);
        return { out, bytes, meta: await sharp(bytes).metadata(), same: Buffer.compare(bytes, data) === 0 };
      };
      const noise = (w, h) => sharp(require("crypto").randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } });
      const sideways = await noise(400, 300).blur(2).jpeg({ quality: 95 })
        .withExif({ IFD0: { Make: "TestCam" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "10/1 0/1 0/1" } }).withMetadata({ orientation: 6 }).toBuffer();
      let r = await run("photo.jpg", sideways, { quality: "70" });
      assert.deepEqual([r.out.filename, r.meta.width, r.meta.height, r.meta.exif, r.meta.orientation, r.same], ["photo-compressed.jpg", 300, 400, undefined, undefined, false]);
      const w = 300, h = 200, raw = Buffer.alloc(w * h * 3);
      for (let i = 0; i < w * h; i += 1) { raw[i * 3] = i % 251; raw[i * 3 + 1] = (i * 7) % 253; raw[i * 3 + 2] = (i * 13) % 255; }
      const many = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
      for (const quality of ["10", "95"]) {
        r = await run(`many-${quality}.png`, many, { quality });
        const pixels = await sharp(r.bytes).ensureAlpha().raw().toBuffer();
        const colors = new Set();
        for (let i = 0; i < pixels.length; i += 4) colors.add(pixels.readUInt32LE(i));
        assert.ok(r.meta.format === "png" && !r.same && colors.size <= 256, `quality ${quality}: ${colors.size} colors`);
      }
      const half = Buffer.alloc(200 * 100 * 4);
      for (let y = 0; y < 100; y += 1) for (let x = 100; x < 200; x += 1) half.set([20, 60, 120, 255], (y * 200 + x) * 4);
      const clear = await sharp(half, { raw: { width: 200, height: 100, channels: 4 } }).png().toBuffer();
      assert.equal((await run("a.png", clear, {})).meta.hasAlpha, true, "PNG keeps transparency");
      assert.equal((await run("b.png", clear, { format: "webp" })).meta.hasAlpha, true, "WebP keeps transparency");
      r = await run("c.png", clear, { format: "jpg" });
      assert.equal(r.out.filename, "c-compressed.jpg");
      assert.deepEqual([...await sharp(r.bytes).extract({ left: 5, top: 5, width: 1, height: 1 }).raw().toBuffer()], [255, 255, 255], "transparent areas become white");
      const tiny = await noise(120, 90).blur(1).jpeg({ quality: 40 }).withExif({ IFD0: { Make: "TestCam" } }).toBuffer();
      r = await run("tiny.jpg", tiny, { quality: "95" });
      assert.ok(r.same && r.meta.exif, "the original comes back unchanged, with its EXIF data");
      assert.equal(r.out.notice, "This image is already well optimized. The original file was returned unchanged.");
      r = await run("tiny2.jpg", tiny, { quality: "95", format: "png" });
      assert.ok(r.meta.format === "png" && r.bytes.length > tiny.length && !r.out.notice, "a format change is returned even when larger");
      await assert.rejects(run("q.jpg", sideways, { quality: "5" }), /Quality must be a whole number between 10 and 95\./);
      await assert.rejects(run("bad.jpg", Buffer.from("This is not an image."), {}), /The image could not be read\. It may be damaged or incomplete\./);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Rotate PDF: the quoted messages are the script's own, and rotating keeps the title, bookmarks and form fields", async () => {
    const text = visibleText(pages["/rotate-pdf"]);
    const source = fs.readFileSync(path.join(TOOLS, "rotatePdf.js"), "utf8");
    assert.match(source, /const MAX_PAGES = 300;/);
    assert.match(source, /updateMetadata: false/);
    for (const [shown, inCode] of [["This PDF is encrypted or password-protected. Remove the protection and try again.", null],
      ["This file is not a valid PDF or is damaged.", null], ["Rotate up to 300 pages at a time (use Split PDF first).", "Rotate up to ${MAX_PAGES} pages at a time (use Split PDF first)."],
      ["Page 12 does not exist. This PDF has 10 pages.", "Page ${n} does not exist. This PDF has ${count} "], ["goes backwards. Write it as 3-5.", "goes backwards. Write it as ${to}-${from}."],
      ["is not a page or a range.", null]]) {
      assert.ok(text.includes(shown), shown);
      assert.ok(source.includes(inCode || shown), `in rotatePdf.js: ${inCode || shown}`);
    }
    for (const statement of ["A page entered twice is rotated once.", "Bookmarks, the document title and form fields are kept.", "ends up turned by 180°", "yourfile-rotated.pdf"]) {
      assert.ok(text.includes(statement), statement);
    }
    assert.match(source, /pages\.add\(n\)/, "pages are collected in a set, so a page entered twice is rotated once");
    assert.match(source, /-rotated\.pdf/);
    // The same pdf-lib steps as the page: load without updating metadata, add the rotation, save.
    const { PDFDocument, PDFName, PDFString, degrees } = require("pdf-lib");
    const doc = await PDFDocument.create();
    doc.setTitle("Report");
    for (let i = 0; i < 3; i += 1) doc.addPage([500, 800]);
    doc.getPage(1).setRotation(degrees(90));
    doc.getForm().createTextField("name").addToPage(doc.getPage(0), { x: 50, y: 500, width: 200, height: 20 });
    const item = doc.context.register(doc.context.obj({ Title: PDFString.of("Chapter 1"), Dest: [doc.getPage(0).ref, "Fit"] }));
    const outline = doc.context.register(doc.context.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }));
    doc.context.lookup(item).set(PDFName.of("Parent"), outline);
    doc.catalog.set(PDFName.of("Outlines"), outline);
    const loaded = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    for (const page of loaded.getPages().slice(1)) page.setRotation(degrees((page.getRotation().angle + 90) % 360));
    const out = await PDFDocument.load(await loaded.save());
    assert.equal(out.getTitle(), "Report");
    assert.ok(out.catalog.get(PDFName.of("Outlines")), "bookmarks kept");
    assert.equal(out.getForm().getFields().length, 1, "form field kept");
    assert.deepEqual(out.getPages().map(p => p.getRotation().angle), [0, 180, 90], "the rotation is added to the current one");
    assert.deepEqual(out.getPages().map(p => [p.getWidth(), p.getHeight()]), [[500, 800], [500, 800], [500, 800]]);
  });

  it("Word to PDF: A4 portrait, no headers, footers or page breaks, left-aligned, links not clickable, footnotes at the end without a stray \"?\"", async () => {
    const text = visibleText(pages["/word-to-pdf"]);
    for (const statement of ["Every page is A4 portrait with standard margins, even if the document uses another page size or landscape pages.",
      "Text is left-aligned.", "Headers, footers and page numbers are not included.", "Page breaks are not kept", "Footnotes are moved to a numbered list at the end of the document.",
      "Web links are shown in blue and underlined, but they cannot be clicked in the PDF.", "letter.pdf"]) {
      assert.ok(text.includes(statement), statement);
    }
    assert.doesNotMatch(text, /ends with a “\?”/);
    const word = fs.readFileSync(path.join(ROOT, "services", "processors", "word.js"), "utf8");
    for (const message of ["The Word document could not be read. It may be damaged.", "This Word document is too large or complex to convert. Split it into smaller documents and try again.",
      "image(s) in an unsupported format were skipped."]) {
      assert.ok(word.includes(message) && text.includes(message), message);
    }
    assert.ok(fs.readFileSync(path.join(ROOT, "public", "js", "core", "toolClient.js"), "utf8").includes("Old .doc files are not supported. Open the file in Word or Google Docs, save it as .docx, and try again."));
    assert.equal(require("../utils/engines").sofficePath(), null, "this test needs the built-in converter, as on the live server");

    const docx = require("docx");
    const { wordToPdf } = require("../services/processors/word");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const convert = async (name, document) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, await docx.Packer.toBuffer(document));
        const out = await wordToPdf({ inputs: [{ path: file, originalName: name, detectedMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }], workDir: dir });
        const bytes = fs.readFileSync(out.path);
        const task = pdfjs.getDocument({ data: new Uint8Array(bytes) });
        const pdf = await task.promise;
        const pagesOut = [];
        for (let i = 1; i <= pdf.numPages; i += 1) {
          const page = await pdf.getPage(i);
          const items = (await page.getTextContent()).items;
          pagesOut.push({ size: page.view.slice(2).map(Math.round), items, annotations: await page.getAnnotations() });
        }
        await task.destroy();
        return { out, pages: pagesOut, text: pagesOut.flatMap(p => p.items.map(x => x.str)).join(" ") };
      };
      const r = await convert("letter.docx", new docx.Document({
        footnotes: { 1: { children: [new docx.Paragraph("Footnote text here")] }, 2: { children: [new docx.Paragraph("Second note")] } },
        sections: [{
          properties: { page: { size: { orientation: docx.PageOrientation.LANDSCAPE } } },
          headers: { default: new docx.Header({ children: [new docx.Paragraph("Header text here")] }) },
          footers: { default: new docx.Footer({ children: [new docx.Paragraph("Footer text here")] }) },
          children: [new docx.Paragraph({ alignment: docx.AlignmentType.CENTER, children: [new docx.TextRun("Centered line")] }),
            new docx.Paragraph({ children: [new docx.TextRun("A note"), new docx.FootnoteReferenceRun(1), new docx.TextRun(" and another"), new docx.FootnoteReferenceRun(2)] }),
            new docx.Paragraph({ children: [new docx.ExternalHyperlink({ link: "https://example.com", children: [new docx.TextRun({ text: "Example link", style: "Hyperlink" })] })] }),
            new docx.Paragraph({ children: [new docx.TextRun("Before break"), new docx.PageBreak(), new docx.TextRun("After break")] })]
        }]
      }));
      assert.equal(r.out.filename, "letter.pdf");
      assert.equal(r.pages.length, 1, "the page break is not kept");
      assert.deepEqual(r.pages[0].size, [595, 842], "A4 portrait for a landscape document");
      assert.doesNotMatch(r.text, /Header text here|Footer text here/);
      assert.equal(Math.round(r.pages[0].items.find(x => x.str.includes("Centered line")).transform[4]), 56, "centered text starts at the left margin");
      assert.deepEqual(r.pages[0].annotations, [], "no clickable links");
      assert.match(r.text, /Example link/);
      assert.match(r.text, /Footnote text here/);
      assert.match(r.text, /Second note/);
      assert.doesNotMatch(r.text, /\?/, "no stray \"?\" after the footnotes");
      assert.equal(r.out.notice, undefined, "no note about characters that could not be drawn");
      // Only the back link is removed: an arrow typed in the document is still replaced and counted.
      const typed = await convert("arrow.docx", new docx.Document({ sections: [{ children: [new docx.Paragraph("Go up ↑ here")] }] }));
      assert.match(typed.text, /Go up \? here/);
      assert.match(String(typed.out.notice), /^1 character\(s\) such as emoji/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Compress Image to 100 KB: the stated search, limits and messages match imageToTarget.js", () => {
    const text = visibleText(pages["/compress-image-to-100kb"]);
    const source = fs.readFileSync(path.join(TOOLS, "imageToTarget.js"), "utf8");
    for (const pin of ["qMin: 0.3,", "qMax: 0.92,", "maxRounds: 4,", "minEdge: 160,", "workPixels: 16_000_000,", "maxPixels: 40_000_000,", "lowMemoryPixels: 16_000_000,",
      "maxFileBytes: 15 * 1024 * 1024", "navigator.deviceMemory < 2", "const targetBytes = targetKb => targetKb * 1000;"]) {
      assert.ok(source.includes(pin), pin);
    }
    for (const statement of ["tries JPG quality settings from 92% down to 30%", "up to four times", "never below 160 pixels on the longer side",
      "scaled down to 16 megapixels", "Up to 40 megapixels, or 16 megapixels on a device that reports less than 2 GB of memory.", "up to 15 MB",
      "under 100,000 bytes", "A JPG that is already under 100 KB is returned unchanged.", "nothing downloads automatically"]) {
      assert.ok(text.includes(statement), statement);
    }
    for (const [shown, inCode] of [["We couldn't get this image under 100 KB.", "We couldn't get this image under ${targetKb} KB."],
      ["We couldn't read this image in your browser. Try a JPG or PNG.", null], ["megapixels, which is too large to process on this device.", null]]) {
      assert.ok(text.includes(shown), shown);
      assert.ok(source.includes(inCode || shown), inCode || shown);
    }
  });

  // Stage 6.6: the image-size article quotes Google and links each quote; its site examples are the real files.
  it("image-size article: every Google quote is shown and linked to its source, and the site examples match the real image files", async () => {
    const html = pages["/blog/best-image-size-for-website-seo.html"];
    const IMAGES = "https://developers.google.com/search/docs/appearance/google-images";
    const EXPERIENCE = "https://developers.google.com/search/docs/appearance/page-experience";
    for (const [quote, source] of [["are often the largest contributor to overall page size, which can make pages slow and expensive to load.", IMAGES],
      ["Core Web Vitals are used by our ranking systems.", EXPERIENCE], ["Google Search always seeks to show the most relevant content, even if the page experience is sub-par.", EXPERIENCE],
      ["BMP, GIF, JPEG, PNG, WebP, SVG, and AVIF.", IMAGES], ["filenames that are short, but descriptive", IMAGES],
      ["also improves accessibility for people who can't see images on web pages", IMAGES], ["suggest analyzing your site speed with PageSpeed Insights", IMAGES]]) {
      const at = html.indexOf(quote);
      assert.ok(at > 0, `quoted: ${quote}`);
      // The paragraph or list item that holds the quote links to its source (or the item before it does, for the follow-up line).
      const start = Math.max(html.lastIndexOf("<p>", at), html.lastIndexOf("<li>", at));
      const block = html.slice(start, html.indexOf(html[start + 1] === "p" ? "</p>" : "</li>", at));
      const previous = html.slice(html.lastIndexOf("<li>", start - 1), start);
      assert.ok(block.includes(`href="${source}"`) || (quote.startsWith("Google Search always") && previous.includes(`href="${source}"`)), `linked to ${source}: ${quote}`);
    }
    const text = visibleText(html);
    for (const claim of [/rank higher/i, /better rankings/i, /negatively impact rankings/i, /bounce rate/i, /conversion rates/i, /under (100|200|500) ?KB when/i, /1920 x 1080|800 x 600|300 x 300/]) {
      assert.doesNotMatch(text, claim, claim);
    }
    const sharp = require("sharp");
    for (const [file, shown, statement] of [["founder-240.jpg", 'alt="Jatin Wadhwani" width="120" height="120"', "is shown at 120 × 120 pixels. The file is 240 × 240 pixels, twice the display size, and 6,542 bytes as a JPG."],
      ["logo-160.png", 'src="/images/logo-160.png" alt="" width="23" height="32"', "is shown at 23 × 32 pixels. The file is 113 × 160 pixels, a PNG of 6,025 bytes."],
      ["share/quickconvert-share-v1.png", null, "is 1200 × 630 pixels, a PNG of 20,636 bytes."]]) {
      assert.ok(text.includes(statement), statement);
      const full = path.join(ROOT, "public", "images", file);
      const meta = await sharp(full).metadata();
      const [, w, h, bytes] = statement.match(/(?:The file is |is )(\d+) × (\d+) pixels.*?([\d,]+) bytes/);
      assert.deepEqual([meta.width, meta.height, fs.statSync(full).size], [Number(w), Number(h), Number(bytes.replace(/,/g, ""))], file);
      if (shown) assert.ok(fs.readFileSync(path.join(ROOT, "public", "pages", file.startsWith("founder") ? "about.html" : "index.html"), "utf8").includes(shown), `${file} display size`);
    }
  });

  it("Organize PDF: the quoted messages, the example name and the 300-page limit are the script's own", () => {
    const text = visibleText(pages["/organize-pdf"]);
    const source = fs.readFileSync(path.join(TOOLS, "organizePdf.js"), "utf8");
    assert.match(source, /const MAX_PAGES = 300;/);
    assert.match(source, /-organized\.pdf/);
    for (const [shown, inCode] of [["This PDF is encrypted or password-protected. Remove the protection and try again.", null], ["This file is not a valid PDF or is damaged.", null],
      ["Organize up to 300 pages at a time (use Split PDF first).", "Organize up to ${MAX_PAGES} pages at a time (use Split PDF first)."], ["No changes yet. Move or delete pages first.", null],
      ["The last page cannot be deleted. A PDF needs at least one page.", null], ["The file changed after it was chosen. Choose it again.", null]]) {
      assert.ok(text.includes(shown), shown);
      assert.ok(source.includes(inCode || shown), inCode || shown);
    }
    for (const statement of ["contract-organized.pdf", "One PDF at a time, up to 300 pages.", "The last page cannot be deleted."]) assert.ok(text.includes(statement), statement);
  });

  it("merge article: what is dropped is stated as measured in Stage 6.4; the image KB pages claim no unmeasured result", () => {
    const merge = visibleText(pages["/blog/how-to-merge-pdf-files-online.html"]);
    for (const statement of ["Bookmarks and the document title of the original files are not kept, and form fields can no longer be filled in.",
      "A digital signature in one of the files is not valid in the merged PDF.", "becomes one 5-page PDF named merged.pdf"]) {
      assert.ok(merge.includes(statement), statement);
    }
    for (const url of ["/compress-image-to-20kb", "/compress-image-to-50kb", "/compress-image-to-100kb"]) {
      assert.doesNotMatch(visibleText(pages[url]), /\b(usually|often)\b|2 to 5 MB|limit is common/i, url);
    }
  });

  it("login and register promise no speed", () => {
    for (const page of ["login.html", "register.html"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "public", "pages", page), "utf8"), /\bfast(er)?\b|quick(ly|est)\b|instant/i, page);
    }
  });

  // Stage 6.7: worked examples measured by the site owner on quickconvert.online (2026-12-18, made-up sample files), pinned exactly.
  it("worked examples: every measured figure is shown exactly, dated, and marked as a made-up sample", () => {
    const PDF = ["(3 pages saved as images, 2,240,647 bytes)", "Low gave 1,037,274 bytes (about 54% smaller)", "Recommended gave 417,382 bytes (about 81% smaller)",
      "Extreme gave 204,143 bytes (about 91% smaller)", "All three results still had 3 pages.", "(3 pages of text only, 4,321 bytes): Recommended gave 4,241 bytes, about 2% smaller.",
      "two made-up sample files that contain no real personal data"];
    const cases = {
      "/blog/compress-pdf-without-losing-quality.html": PDF,
      "/blog/how-to-compress-pdf-for-email.html": PDF,
      "/compress-pdf": ["A 3-page scanned letter of 2,240,647 bytes became 1,037,274 bytes with Low, 417,382 bytes with Recommended and 204,143 bytes with Extreme, and every result kept its 3 pages.",
        "A 3-page typed report of 4,321 bytes became 4,241 bytes with Recommended", "two made-up sample files"],
      "/compress-image-to-20kb": ["a 1600 × 600 PNG of 48,142 bytes. The result was a JPG of 19.7 KB (19,744 bytes), still 1600 × 600 pixels.", "a made-up sample signature"],
      "/compress-image-to-50kb": ["a 3000 × 4000 JPG of 2,677,658 bytes. The result was a JPG of 47.1 KB (47,068 bytes) at 784 × 1045 pixels.", "a made-up sample portrait (a plain silhouette, not a real person)"],
      "/compress-image-to-100kb": ["a 4000 × 3000 JPG of 1,586,221 bytes. The result was a JPG of 94.3 KB (94,274 bytes) at 2376 × 1782 pixels, and its small text was still easy to read.", "a made-up sample certificate photo"]
    };
    for (const [url, statements] of Object.entries(cases)) {
      const text = visibleText(pages[url]);
      for (const statement of statements) assert.ok(text.includes(statement), `${url}: ${statement}`);
      assert.ok(text.includes("December 18, 2026"), `${url}: measurement date`);
      assert.match(text, /Results depend on the (file|image|photo)/, `${url}: results vary by file`);
    }
    // The KB shown is the KB these pages use (1 KB = 1,000 bytes); the percentages follow from the bytes.
    for (const [kb, bytes] of [["19.7", 19744], ["47.1", 47068], ["94.3", 94274]]) assert.equal((bytes / 1000).toFixed(1), kb);
    for (const [after, percent] of [[1037274, 54], [417382, 81], [204143, 91]]) assert.equal(Math.round((1 - after / 2240647) * 100), percent);
    assert.equal(Math.round((1 - 4241 / 4321) * 100), 2);
  });

  it("upload-check article: the tool lists match each page's Processed row, and every request it names is in the code", () => {
    const text = visibleText(pages["/blog/check-if-a-pdf-tool-uploads-your-file.html"]);
    const processed = url => (pages[url].match(/<dt>Processed<\/dt><dd>([^<]*)<\/dd>/) || [])[1];
    const BROWSER = { "Rotate PDF": "/rotate-pdf", "Organize PDF": "/organize-pdf", "Add Page Numbers": "/add-page-numbers", "Add Watermark": "/add-watermark", "PDF to JPG": "/pdf-to-jpg", "PDF to PNG": "/pdf-to-png" };
    const SERVER = { "Compress PDF": "/compress-pdf", "Merge PDF": "/merge-pdf", "Split PDF": "/split-pdf", "PDF to Word": "/pdf-to-word", "Word to PDF": "/word-to-pdf", "Image to PDF": "/image-to-pdf", "Compress Image": "/compress-image", "Image Resizer": "/image-resizer" };
    assert.ok(text.includes(`On QuickConvert, ${Object.keys(BROWSER).join(", ")} and the Compress Image to 20, 50 and 100 KB pages run in your browser.`));
    assert.ok(text.includes(`${Object.keys(SERVER).slice(0, -1).join(", ")} and Image Resizer run on our server`));
    const inBrowser = [...Object.values(BROWSER), "/compress-image-to-20kb", "/compress-image-to-50kb", "/compress-image-to-100kb"];
    for (const url of inBrowser) assert.match(processed(url), /^In your browser\./, url);
    for (const url of Object.values(SERVER)) assert.match(processed(url), /^On our server\./, url);
    const withRow = Object.keys(pages).filter(url => processed(url));
    assert.deepEqual(withRow.sort(), [...inBrowser, ...Object.values(SERVER)].sort(), "every tool page is in one of the two lists");
    // The requests and the message quoted in the article.
    const read = file => fs.readFileSync(path.join(ROOT, "public", "js", file), "utf8");
    assert.ok(text.includes("“Network error. Check your connection and try again.”") && read("core/toolClient.js").includes('"Network error. Check your connection and try again."'));
    assert.ok(text.includes("/vendor/pdf-lib/pdf-lib.min.js") && read("core/pdfLibLoader.js").includes("/vendor/pdf-lib/pdf-lib.min.js"));
    assert.ok(text.includes("one new POST request to /compress-image") && read("tools/compressor.js").includes('url: "/compress-image"'));
    assert.match(read("core/toolClient.js"), /xhr\.open\("POST", url\)/);
    // "Other requests you may see": only what the pages really load.
    const sitemapPages = Object.keys(pages);
    for (const url of sitemapPages) {
      assert.ok(pages[url].includes("https://www.googletagmanager.com/gtag/js?id=G-P0J95EMTB3") && pages[url].includes("/js/core/consent.js"), `${url}: Analytics and consent script`);
      assert.equal(pages[url].includes("pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"), url === "/", `${url}: advertising script only on the home page`);
    }
    assert.ok(text.includes("Every page in our site map loads Google Analytics") && text.includes("Our home page also loads Google's advertising script."));
    assert.match(read("core/site.js"), /if \(window\.QCSession\?\.hinted\(\)\) \{\s*window\.QCSession\.load\(\)/, "the sign-in check only after an earlier sign-in");
    assert.ok(text.includes("If you have signed in on that browser before, each page also asks our server whether you are still signed in"));
    assert.match(read("core/toolClient.js"), /loadLimits\(\); \/\/ early/);
    assert.deepEqual(fs.readdirSync(TOOLS).filter(f => /QCTools\.init\(/.test(fs.readFileSync(path.join(TOOLS, f), "utf8"))).length, 8, "upload limits are asked for only by the 8 server tools");
  });

  it("sideways and A4 articles: rotation, page sizes, margins and pixel sizes come from the code and the real tools", async () => {
    const sideways = visibleText(pages["/blog/why-a-pdf-opens-sideways.html"]);
    const paper = visibleText(pages["/blog/a4-vs-us-letter-pdf-page-sizes.html"]);
    const { PDFDocument, degrees } = require("pdf-lib");
    const { mergePdf } = require("../services/processors/pdf");
    const { imagesToPdf } = require("../services/processors/image");
    const sharp = require("sharp");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      // A4 turned by 90 degrees is shown 842 × 595.
      const turnedDoc = await PDFDocument.create();
      turnedDoc.addPage([595.28, 841.89]).setRotation(degrees(90));
      const turned = path.join(dir, "turned.pdf");
      fs.writeFileSync(turned, await turnedDoc.save());
      const task = pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(turned)) });
      const viewport = (await (await task.promise).getPage(1)).getViewport({ scale: 1 });
      assert.deepEqual([Math.round(viewport.width), Math.round(viewport.height)], [842, 595]);
      await task.destroy();
      assert.ok(sideways.includes("an A4 page is 595 points wide and 842 points high") && sideways.includes("a viewer shows it 842 points wide and 595 points high"));
      // Merge keeps the rotation and both page sizes.
      const letterDoc = await PDFDocument.create();
      letterDoc.addPage([612, 792]);
      const letter = path.join(dir, "letter.pdf");
      fs.writeFileSync(letter, await letterDoc.save());
      const merged = await mergePdf({ inputs: [{ path: turned, originalName: "turned.pdf" }, { path: letter, originalName: "letter.pdf" }], workDir: dir });
      const pages2 = (await PDFDocument.load(fs.readFileSync(merged.path))).getPages();
      assert.deepEqual(pages2.map(p => [+p.getWidth().toFixed(2), +p.getHeight().toFixed(2), p.getRotation().angle]), [[595.28, 841.89, 90], [612, 792, 0]]);
      assert.ok(sideways.includes("a page turned with Rotate PDF kept its rotation in the merged file"));
      assert.ok(paper.includes("a PDF with one A4 page (595 × 842 points) and one Letter page (612 × 792 points)"));
      // Organize PDF labels, Rotate PDF quarter turns.
      const organize = fs.readFileSync(path.join(TOOLS, "organizePdf.js"), "utf8");
      assert.match(organize, /\["A4", 595, 842\]/);
      assert.match(organize, /\["Letter", 612, 792\]/);
      assert.match(organize, /`\$\{paper \? paper\[0\] : `\$\{mm\(w\)\} × \$\{mm\(h\)\} mm`\} · \$\{shape\}`/);
      assert.ok(sideways.includes("“A4 · landscape”") && paper.includes("“A4 · portrait” or “Letter · portrait”"));
      assert.match(fs.readFileSync(path.join(TOOLS, "rotatePdf.js"), "utf8"), /Math\.round\(angle \/ 90\) \* 90/);
      // Image to PDF: one pixel is one point; A4 and Letter sizes; margins.
      const imageSource = fs.readFileSync(path.join(ROOT, "services", "processors", "image.js"), "utf8");
      assert.match(imageSource, /a4: \[595\.28, 841\.89\],\s*letter: \[612, 792\]/);
      assert.match(imageSource, /const MARGINS = \{ none: 0, small: 20, large: 40 \};/);
      const photo = path.join(dir, "photo.jpg");
      await sharp({ create: { width: 300, height: 400, channels: 3, background: "#9ab" } }).jpeg().toFile(photo);
      const fit = await imagesToPdf({ inputs: [{ path: photo, originalName: "photo.jpg" }], options: { pageSize: "fit" }, workDir: dir });
      const fitPage = (await PDFDocument.load(fs.readFileSync(fit.path))).getPage(0);
      assert.deepEqual([fitPage.getWidth(), fitPage.getHeight()], [300, 400], "one pixel = one point");
      assert.ok(paper.includes("A 3000 × 4000 pixel phone photo becomes a page of 3000 × 4000 points, about 106 × 141 cm."));
      assert.deepEqual([3000, 4000].map(p => Math.round(p / 72 * 2.54)), [106, 141]);
      assert.ok(paper.includes("The Small and Large margins are 20 and 40 points, about 7 and 14 mm."));
      assert.deepEqual([20, 40].map(p => Math.round(p / 72 * 25.4)), [7, 14]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // Sizes and arithmetic in the A4 article.
    const mm = p => p / 72 * 25.4;
    assert.ok(paper.includes("A4 is about 6 mm narrower and about 18 mm taller than Letter."));
    assert.deepEqual([Math.round(mm(612) - mm(595.28)), Math.round(mm(841.89) - mm(792))], [6, 18]);
    assert.ok(paper.includes("An A4 page on Letter paper is printed at about 94% of its size, and a Letter page on A4 paper at about 97%"));
    assert.equal(Math.round(Math.min(612 / 595.28, 792 / 841.89) * 100), 94);
    assert.equal(Math.round(Math.min(595.28 / 612, 841.89 / 792) * 100), 97);
    // PDF to JPG/PNG pixel sizes: the tool's scales, rounded down like pdfToImages.mjs.
    const scales = [...fs.readFileSync(path.join(ROOT, "public", "pages", "pdf-to-jpg.html"), "utf8").matchAll(/<option value="([\d.]+)"[^>]*>(Standard|High|Print) \(/g)].map(m => Number(m[1]));
    assert.deepEqual(scales, [1.39, 2, 4.17]);
    assert.match(fs.readFileSync(path.join(TOOLS, "pdfToImages.mjs"), "utf8"), /canvas\.width = Math\.floor\(viewport\.width\);/);
    const px = (w, h) => scales.map(s => `${Math.floor(w * s)} × ${Math.floor(h * s)}`);
    assert.deepEqual(px(595.28, 841.89), ["827 × 1170", "1190 × 1683", "2482 × 3510"]);
    assert.deepEqual(px(612, 792), ["850 × 1100", "1224 × 1584", "2552 × 3302"]);
    assert.ok(paper.includes("A4: 827 × 1170 pixels at Standard (100 DPI), 1190 × 1683 at High (144 DPI) and 2482 × 3510 at Print (300 DPI)."));
    assert.ok(paper.includes("US Letter: 850 × 1100 pixels at Standard, 1224 × 1584 at High and 2552 × 3302 at Print."));
  });

  // Stage 6.8: three new articles. Each statement is checked against the code or the real processing code.
  it("PDF to Word article: what came through and what didn't is what the real converter does", async () => {
    const text = visibleText(pages["/blog/what-survives-pdf-to-word-conversion.html"]).replace(/\s+([.,:;)])/g, "$1");
    const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
    const { pdfToWord } = require("../services/processors/pdf");
    const sharp = require("sharp");
    const JSZip = require("jszip");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const doc = await PDFDocument.create();
      const regular = await doc.embedFont(StandardFonts.Helvetica);
      const bold = await doc.embedFont(StandardFonts.HelveticaBold);
      const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
      const page = doc.addPage([595.28, 841.89]);
      const draw = (s, x, y, size, font = regular) => page.drawText(s, { x, y, size, font });
      draw("Quarterly Report", 56, 780, 24, bold);
      draw("Sales summary", 56, 748, 14, bold);
      draw("This made-up report tests what a PDF to Word", 56, 720, 11);
      draw("conversion keeps. The last word of this line is docu-", 56, 706, 11);
      draw("mented across two lines.", 56, 692, 11);
      let x = 56;
      for (const [s, font] of [["Normal text, ", regular], ["bold text", bold], [" and ", regular], ["italic text", italic]]) { draw(s, x, 660, 11, font); x += font.widthOfTextAtSize(s, 11); }
      for (const [i, y] of [[1, 620], [2, 606], [3, 592]]) { draw(`Left column line ${i}`, 56, y, 11); draw(`Right column line ${i}`, 320, y, 11); }
      [["Item", "Qty", "Price"], ["Paper", "2", "4.50"], ["Ink", "1", "12.00"]].forEach((row, r) => row.forEach((cell, c) => {
        page.drawRectangle({ x: 56 + c * 120, y: 534 - r * 22, width: 120, height: 22, borderColor: rgb(0, 0, 0), borderWidth: 1 });
        draw(cell, 62 + c * 120, 540 - r * 22, 11, r ? regular : bold);
      }));
      const png = await sharp({ create: { width: 100, height: 60, channels: 3, background: "#3a7" } }).png().toBuffer();
      page.drawImage(await doc.embedPng(png), { x: 56, y: 380, width: 100, height: 60 });
      draw("Website: https://example.com/report", 56, 350, 11);
      doc.addPage([792, 612]).drawText("Appendix page in landscape Letter size.", { x: 56, y: 540, size: 11, font: regular });
      const input = path.join(dir, "word-test.pdf");
      fs.writeFileSync(input, await doc.save());
      const result = await pdfToWord({ inputs: [{ path: input, originalName: "word-test.pdf", size: fs.statSync(input).size }], workDir: dir });
      assert.equal(result.filename, "word-test.docx");
      const zip = await JSZip.loadAsync(fs.readFileSync(result.path));
      const xml = await zip.file("word/document.xml").async("string");
      const paragraphs = [...xml.matchAll(/<w:p(?: [^>]*)?>([\s\S]*?)<\/w:p>/g)].map(m => ({
        style: (m[1].match(/<w:pStyle w:val="([^"]+)"/) || [])[1],
        pageBreak: /<w:pageBreakBefore/.test(m[1]),
        runs: [...m[1].matchAll(/<w:r>([\s\S]*?)<\/w:r>/g)].map(r => ({ text: (r[1].match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/) || [])[1] || "", bold: /<w:b\/>/.test(r[1]), italic: /<w:i\/>/.test(r[1]) }))
      })).map(p => ({ ...p, text: p.runs.map(r => r.text).join("") }));
      const find = start => paragraphs.find(p => p.text.startsWith(start));
      // What came through.
      assert.equal(find("Quarterly Report").style, "Heading1");
      assert.equal(find("Sales summary").style, "Heading2");
      assert.ok(text.includes("the title became a Heading 1 and the subheading a Heading 2") && text.includes("about 1.45 times larger or more becomes Heading 1, and about 1.2 times larger becomes Heading 2"));
      assert.match(fs.readFileSync(path.join(ROOT, "services", "processors", "pdf.js"), "utf8"), /ratio >= 1\.45 \? HeadingLevel\.HEADING_1 : ratio >= 1\.2 \? HeadingLevel\.HEADING_2/);
      assert.equal(find("This made-up report").text, "This made-up report tests what a PDF to Word conversion keeps. The last word of this line is documented across two lines.");
      assert.ok(text.includes("the three lines became one paragraph") && text.includes("“docu-” and “mented” were joined back into “documented”"));
      const mixed = find("Normal text").runs;
      assert.ok(mixed.some(r => r.bold && r.text.includes("bold text")) && mixed.some(r => r.italic && r.text.includes("italic text")));
      assert.ok(find("Appendix page").pageBreak, "the second page starts on a new page");
      assert.ok(find("Website:").text.includes("https://example.com/report"));
      // What didn't come through.
      assert.equal(find("Left column line 1").text.replace(/\s+/g, " ").trim(), "Left column line 1 Right column line 1 Left column line 2 Right column line 2 Left column line 3 Right column line 3");
      assert.ok(text.includes("The result was one paragraph reading “Left column line 1 Right column line 1 Left column line 2 …”"));
      assert.ok(!/<w:tbl>/.test(xml) && find("Paper").text.replace(/\s+/g, " ").trim() === "Paper 2 4.50" && find("Item").runs[0].bold);
      assert.ok(!/<w:drawing>/.test(xml) && !Object.keys(zip.files).some(name => name.startsWith("word/media")));
      assert.match(xml, /<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"\/>/);
      assert.match(xml, /<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/);
      assert.ok(text.includes("the landscape Letter page became an A4 portrait page like page 1. Every page gets margins of 0.75 inches, about 19 mm"));
      assert.equal(1080 / 1440, 0.75);
      assert.ok(!/<w:rFonts|<w:jc /.test(xml), "no font or alignment is set");
      // Every hyphen at a line end is removed.
      assert.ok(fs.readFileSync(path.join(ROOT, "services", "processors", "pdf.js"), "utf8").includes("if (/-$/.test(last.text) && !/\\s-$/.test(last.text)) last.text = last.text.slice(0, -1);"));
      assert.ok(text.includes("a hyphen at the end of a line is always removed"));
      // A PDF that holds only a picture is refused with the quoted message.
      const scanDoc = await PDFDocument.create();
      const jpg = await sharp({ create: { width: 200, height: 280, channels: 3, background: "#eee" } }).jpeg().toBuffer();
      scanDoc.addPage([595.28, 841.89]).drawImage(await scanDoc.embedJpg(jpg), { x: 0, y: 0, width: 595.28, height: 841.89 });
      const scan = path.join(dir, "scan.pdf");
      fs.writeFileSync(scan, await scanDoc.save());
      const message = "This PDF has no selectable text (it is probably a scan or images). Text recognition (OCR) is not supported yet.";
      await assert.rejects(pdfToWord({ inputs: [{ path: scan, originalName: "scan.pdf" }], workDir: dir }), err => err.message === message);
      assert.ok(text.includes(`“${message}”`));
      assert.ok(text.includes("One PDF at a time, up to 15 MB and 2,000 pages."));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("split article: the measured figures are pinned, and the real Split PDF behaves as the article says", async () => {
    const text = visibleText(pages["/blog/does-splitting-a-pdf-make-it-smaller.html"]).replace(/\s+([.,:;)])/g, "$1");
    for (const statement of ["A scanned letter of 3 pages and 2,240,647 bytes", "the parts were 747,119, 747,109 and 747,596 bytes: 2,241,824 bytes together",
      "A typed report of 3 pages and 4,321 bytes", "The parts were 1,881, 1,885 and 1,876 bytes: 5,642 bytes together, about 31% more than the original",
      "A ten-page report of 20,275 bytes", "the ten parts were between 8,789 and 8,802 bytes each: 87,965 bytes together, about 4.3 times the original",
      "they were 13,927 and 13,917 bytes", "Extracting pages 1 and 2 gave one file of 10,086 bytes",
      "the same scanned letter went from 2,240,647 bytes to 417,382 bytes with the Recommended level", "At most 500 new PDFs from one split"]) {
      assert.ok(text.includes(statement), statement);
    }
    assert.equal(747119 + 747109 + 747596, 2241824);
    assert.equal(1881 + 1885 + 1876, 5642);
    assert.equal(Math.round((5642 / 4321 - 1) * 100), 31);
    assert.equal([8795, 8802, 8801, 8793, 8793, 8802, 8798, 8800, 8789, 8792].reduce((a, b) => a + b), 87965);
    assert.equal((87965 / 20275).toFixed(1), "4.3");
    // The real Split PDF on a ten-page report that shares one embedded font: every part is smaller than the original,
    // the single pages together are more than 4 times larger, and two five-page parts are smaller together than ten single pages.
    const { PDFDocument } = require("pdf-lib");
    const fontkit = require("@pdf-lib/fontkit");
    const JSZip = require("jszip");
    const { splitPdf } = require("../services/processors/pdf");
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "qc-claims-"));
    try {
      const doc = await PDFDocument.create();
      doc.registerFontkit(fontkit);
      const font = await doc.embedFont(fs.readFileSync(path.join(ROOT, "assets", "fonts", "NotoSans-Regular.ttf")), { subset: true });
      for (let i = 1; i <= 10; i += 1) {
        const page = doc.addPage([595.28, 841.89]);
        page.drawText(`Chapter ${i}`, { x: 56, y: 780, size: 18, font });
        for (let l = 0; l < 40; l += 1) page.drawText(`Line ${l + 1} of a made-up ten-page report with its font embedded once, page ${i}.`, { x: 56, y: 750 - l * 16, size: 10, font });
      }
      const input = path.join(dir, "ten-page-report.pdf");
      fs.writeFileSync(input, await doc.save());
      const original = fs.statSync(input).size;
      const parts = async every => {
        const work = fs.mkdtempSync(path.join(dir, "w-"));
        const result = await splitPdf({ inputs: [{ path: input, originalName: "ten-page-report.pdf", size: original }], options: { mode: "every", every }, workDir: work });
        const zip = await JSZip.loadAsync(fs.readFileSync(result.path));
        return Promise.all(Object.values(zip.files).map(async f => (await f.async("nodebuffer")).length));
      };
      const singles = await parts(1);
      const halves = await parts(5);
      assert.equal(singles.length, 10);
      for (const size of [...singles, ...halves]) assert.ok(size < original);
      const sum = list => list.reduce((a, b) => a + b, 0);
      assert.ok(sum(singles) > 4 * original, `${sum(singles)} > 4 × ${original}`);
      assert.ok(sum(halves) < sum(singles) && sum(halves) > original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("DPI article and PDF to JPG/PNG pages: pixel sizes and file names follow the code", () => {
    const dpi = visibleText(pages["/blog/pdf-to-image-dpi-100-144-or-300.html"]).replace(/\s+([.,:;)])/g, "$1");
    const code = fs.readFileSync(path.join(TOOLS, "pdfToImages.mjs"), "utf8");
    // Pixel sizes: the page size in points times the scale of each setting, rounded down, capped at 16 megapixels.
    for (const page of ["pdf-to-jpg", "pdf-to-png"]) {
      const html = fs.readFileSync(path.join(ROOT, "public", "pages", `${page}.html`), "utf8");
      assert.deepEqual([...html.matchAll(/<option value="([\d.]+)"[^>]*>(Standard \(100 DPI\)|High \(144 DPI\)|Print \(300 DPI\))<\/option>/g)].map(m => m[1]), ["1.39", "2", "4.17"], page);
    }
    assert.ok(code.includes("canvas.width = Math.floor(viewport.width);") && code.includes("const MAX_PIXELS = 16_000_000;"));
    assert.ok(code.includes("if (pixels > MAX_PIXELS) viewport = page.getViewport({ scale: scale * Math.sqrt(MAX_PIXELS / pixels) });"));
    const size = ([w, h], scale) => {
      let s = scale;
      if (w * s * h * s > 16_000_000) s *= Math.sqrt(16_000_000 / (w * s * h * s));
      return [Math.floor(w * s), Math.floor(h * s)];
    };
    const [standard, high, print] = [1.39, 2, 4.17];
    const fmt = ([w, h]) => `${w} × ${h}`;
    const A4 = [595.28, 841.89], LETTER = [612, 792], A3 = [841.89, 1190.55];
    assert.ok(dpi.includes(`A4: ${fmt(size(A4, standard))} pixels at Standard, ${fmt(size(A4, high))} at High and ${fmt(size(A4, print))} at Print.`));
    assert.ok(dpi.includes(`US Letter: ${fmt(size(LETTER, standard))} pixels at Standard, ${fmt(size(LETTER, high))} at High and ${fmt(size(LETTER, print))} at Print.`));
    assert.ok(dpi.includes(`an A3 page at Print would be ${Math.floor(A3[0] * print)} × ${Math.floor(A3[1] * print)} pixels, but in our test it came out at ${fmt(size(A3, print))} pixels`));
    assert.equal(Math.round(size(A3, print)[0] / (A3[0] / 72)), 288);
    assert.ok(dpi.includes("It is saved at 92% quality") && code.includes("canvasToBlob(canvas, `image/${format}`, 0.92)"));
    for (const figure of ["224,508 bytes at Standard, 359,264 at High and 1,024,723 at Print", "176,741, 324,342 and 832,847 bytes", "651,579 bytes as JPG and 3,856,643 bytes as PNG"]) assert.ok(dpi.includes(figure), figure);
    // File names: one image per page, numbered with leading zeros to the width of the page count; several pages go in one ZIP.
    assert.ok(code.includes("const pad = String(pdf.numPages).length;"));
    assert.ok(code.includes("name: `${stem}-page-${String(i).padStart(pad, \"0\")}.${ext}`"));
    assert.ok(code.includes("? { blob: new Blob([entries[0].data], { type: `image/${format}` }), filename: entries[0].name }") && code.includes(": { blob: zip(entries), filename: `${stem}-${ext}.zip` };"));
    const names = (pages, ext) => {
      const pad = String(pages).length;
      const files = Array.from({ length: pages }, (_, i) => `report-page-${String(i + 1).padStart(pad, "0")}.${ext}`);
      return pages === 1 ? { download: files[0], files } : { download: `report-${ext}.zip`, files };
    };
    assert.equal(names(1, "jpg").download, "report-page-1.jpg");
    assert.deepEqual(names(3, "png"), { download: "report-png.zip", files: ["report-page-1.png", "report-page-2.png", "report-page-3.png"] });
    assert.equal(names(12, "jpg").files[0], "report-page-01.jpg");
    assert.ok(dpi.includes(`A one-page PDF gives one image, named like ${names(1, "jpg").download}. A longer PDF gives a ZIP file, named like ${names(3, "jpg").download}, with one image per page: ${names(3, "jpg").files[0]}, ${names(3, "jpg").files[1]} and so on. From 10 pages up, the page numbers get leading zeros so the files sort in order, such as ${names(10, "jpg").files[0]}. PDF to PNG names its files the same way, ending in.png.`));
    const png = visibleText(pages["/pdf-to-png"]).replace(/\s+([.,:;)])/g, "$1");
    assert.ok(png.includes(`A longer PDF downloads as a ZIP named like ${names(3, "png").download}, with one PNG per page named like ${names(3, "png").files[0]}. From 10 pages up, the page numbers get leading zeros so the files sort in order, such as ${names(10, "png").files[0]}.`));
    // Every image or ZIP name shown on any sitemap page is one the code can produce.
    const allowed = new Set([...["jpg", "png"].flatMap(ext => [names(1, ext).download, names(3, ext).download, ...names(3, ext).files.slice(0, 2), names(10, ext).files[0]])]);
    for (const [url, html] of Object.entries(pages)) {
      for (const [name] of visibleText(html).matchAll(/\b[\w-]+-page-\d+\.(?:jpg|png)\b|\b[\w-]+-(?:jpg|png)\.zip\b/g)) assert.ok(allowed.has(name), `${url}: ${name}`);
    }
  });

  it("every FAQ answer in structured data is shown on its page", () => {
    const norm = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
    let answers = 0;
    for (const [url, html] of Object.entries(pages)) {
      const text = norm(html.replace(/<head[\s\S]*?<\/head>/i, " ").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, ""));
      for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
        const data = JSON.parse(json);
        if (data["@type"] !== "FAQPage") continue;
        for (const q of data.mainEntity) { answers += 1; assert.ok(text.includes(norm(q.acceptedAnswer.text)), `${url}: ${q.name}`); }
      }
    }
    assert.ok(answers > 40, `${answers} answers`);
  });
});
