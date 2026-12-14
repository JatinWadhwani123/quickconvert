// Phase 3 P0-5: tool pages must describe where files are processed truthfully.
// Six tools upload the file to the server (their script posts it with QCTools to an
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
  "/jpg-to-pdf": "converter.js", // Stage 5.6
  "/compress-pdf-to-100kb": "pdfCompressor.js",
  "/compress-pdf-to-200kb": "pdfCompressor.js"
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
    "/blog/how-to-compress-pdf-for-email.html": null,
    "/blog/reduce-pdf-size-for-gmail.html": null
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
