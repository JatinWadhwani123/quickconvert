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
    const BANNED = [/\binstant(ly)?\b/i, /lightning/i, /in seconds/i, /a few seconds/i, /noticeable quality loss/i, /100% free/i, /SEO rankings/i];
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
