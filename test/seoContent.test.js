// Stage 5.2: page titles, FAQ structured data, blog articles, Analytics coverage and
// US spelling. File checks only (no server).
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC = path.join(__dirname, "..", "public");
const read = rel => fs.readFileSync(path.join(PUBLIC, rel), "utf8");
const text = s => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const jsonLd = h => [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));

function htmlFiles(dir = PUBLIC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "vendor" ? [] : htmlFiles(full);
    return e.name.endsWith(".html") && !e.name.startsWith("google") ? [path.relative(PUBLIC, full).replace(/\\/g, "/")] : [];
  });
}

const ARTICLES = fs.readdirSync(path.join(PUBLIC, "blog")).filter(f => f.endsWith(".html") && f !== "index.html").map(f => `blog/${f}`); // index.html is the blog index (Stage 5.4a-2)

describe("SEO content", () => {
  it("every title is at most 60 characters and ends with the one brand separator", () => {
    for (const file of htmlFiles()) {
      const title = text(read(file).match(/<title>([\s\S]*?)<\/title>/)[1]);
      assert.ok(title.length <= 60, `${file}: ${title.length} characters`);
      assert.match(title, /^[^|–]+ \| QuickConvert$/, `${file}: "${title}"`);
      assert.doesNotMatch(title, / - /, `${file}: "${title}"`);
    }
  });

  it("the homepage H1 names the main search term", () => {
    assert.match(read("pages/index.html"), /<h1 id="heroTitle">Free online PDF and image tools<\/h1>/);
  });

  it("FAQ structured data says exactly what the visible FAQ says, on every tool page that has one", () => {
    const pages = fs.readdirSync(path.join(PUBLIC, "pages")).filter(f => f.endsWith(".html") && f !== "index.html");
    let checked = 0;
    for (const page of pages) {
      const h = read(`pages/${page}`);
      const start = h.indexOf("Frequently Asked Questions");
      const faq = jsonLd(h).find(x => x["@type"] === "FAQPage");
      if (start < 0) {
        assert.equal(faq, undefined, `${page}: schema without a visible FAQ`);
        continue;
      }
      const visible = [...h.slice(start, h.indexOf("</div>", start)).matchAll(/<h4>([\s\S]*?)<\/h4>\s*<p>([\s\S]*?)<\/p>/g)].map(m => [text(m[1]), text(m[2])]);
      assert.ok(faq, `${page}: visible FAQ without schema`);
      assert.deepEqual(faq.mainEntity.map(q => [q.name, q.acceptedAnswer.text]), visible, page);
      checked++;
    }
    assert.equal(checked, 17, "FAQ pages checked"); // 17 since Stage 6.2 (3 tool pages merged)
    for (const page of ["merge-pdf", "pdf-to-jpg"]) assert.ok(jsonLd(read(`pages/${page}.html`)).some(x => x["@type"] === "FAQPage"), page);
  });

  it("PDF to JPG's and PDF to PNG's FAQs are truthful: the PDF is not uploaded", () => {
    const h = read("pages/pdf-to-jpg.html");
    assert.match(h, /<h4>Is my PDF uploaded\?<\/h4>\s*<p>No\. Your PDF is turned into JPG images in your browser and is not uploaded to our server\.<\/p>/);
    assert.doesNotMatch(h, /files are deleted automatically/);
    const png = read("pages/pdf-to-png.html");
    assert.match(png, /<h4>Is my file secure\?<\/h4>\s*<p>Yes\. Your PDF is turned into PNG images in your browser and is not uploaded to our server\.<\/p>/);
    assert.doesNotMatch(png, /deleted after conversion/);
  });

  it("every article has Article schema matching its H1, description and visible dates, plus links to two tools", () => {
    assert.equal(ARTICLES.length, 11); // Stage 6.7: three new articles. Stage 6.8: three more
    // First-commit dates: the five original articles 2026-03-18, the Stage 6.7 articles their own commit day.
    const PUBLISHED = { "blog/check-if-a-pdf-tool-uploads-your-file.html": "2026-12-18", "blog/why-a-pdf-opens-sideways.html": "2026-12-18", "blog/a4-vs-us-letter-pdf-page-sizes.html": "2026-12-18",
      "blog/what-survives-pdf-to-word-conversion.html": "2026-12-18", "blog/does-splitting-a-pdf-make-it-smaller.html": "2026-12-18", "blog/pdf-to-image-dpi-100-144-or-300.html": "2026-12-18" };
    for (const file of ARTICLES) {
      const h = read(file);
      const article = jsonLd(h).find(x => x["@type"] === "Article");
      assert.ok(article, `${file}: Article schema`);
      assert.equal(article.headline, text(h.match(/<h1>([\s\S]*?)<\/h1>/)[1]), `${file}: headline`);
      assert.equal(article.description, h.match(/<meta name="description" content="([^"]+)">/)[1], `${file}: description`);
      assert.equal(article.mainEntityOfPage, h.match(/<link rel="canonical" href="([^"]+)">/)[1], `${file}: URL`);
      const shown = [...h.match(/<p class="qip-article-date">([\s\S]*?)<\/p>/)[1].matchAll(/<time datetime="([\d-]+)">/g)].map(m => m[1]);
      // One visible date only when the article has not been updated since it was published; otherwise both.
      assert.deepEqual(shown, article.datePublished === article.dateModified ? [article.datePublished] : [article.datePublished, article.dateModified], `${file}: visible dates`);
      assert.equal(article.datePublished, PUBLISHED[file] || "2026-03-18", `${file}: first-commit date`);
      assert.ok(article.dateModified >= article.datePublished, `${file}: updated after published`);
      assert.deepEqual(article.author, { "@type": "Organization", name: "QuickConvert", url: "https://quickconvert.online/" }, `${file}: author`);
      const tools = h.match(/<p class="qip-article-tools">([\s\S]*?)<\/p>/)[1].match(/href="\/[a-z-]+"/g);
      assert.equal(tools.length, 2, `${file}: two tool links`);
      const description = h.match(/<meta name="description" content="([^"]+)">/)[1];
      assert.ok(description.length <= 155, `${file}: description ${description.length} characters`);
    }
  });

  // Stage 6.7: an article never lists itself among its related articles.
  it("no blog article lists its own URL in Related Articles", () => {
    for (const file of ARTICLES) {
      const h = read(file);
      const related = h.match(/<h2>Related Articles<\/h2>([\s\S]*?)<\/ul>/);
      if (!related) continue;
      assert.ok(!related[1].includes(`href="/${file}"`), `${file}: links to itself`);
      assert.ok(!/aria-current/.test(related[1]), `${file}: no current-page entry`);
      assert.ok((related[1].match(/<li>/g) || []).length >= 3, `${file}: related articles listed`);
    }
  });

  it("the blog and the guide load the same Analytics snippet as the tool pages", () => {
    const snippet = '<script async src="https://www.googletagmanager.com/gtag/js?id=G-P0J95EMTB3"></script>\n<script defer src="/js/core/analytics.js"></script>'; // deferred since Stage 5.5
    const norm = s => s.replace(/\r\n/g, "\n");
    assert.ok(norm(read("pages/compress-pdf.html")).includes(snippet), "tool page reference");
    for (const file of [...ARTICLES, "pdf-tools-guide.html"]) assert.ok(norm(read(file)).includes(snippet), file);
  });

  it("visible text uses US spelling", () => {
    const BRITISH = /\b(Cancelled|cancelled\.|was cancelled|optimised|optimise\b|recognise|colours?\b|organise|behaviour|favourite|centre\b)/;
    const files = [...htmlFiles(), ...["js/core", "js/pages", "js/tools"].flatMap(d => fs.readdirSync(path.join(PUBLIC, d)).map(f => `${d}/${f}`))];
    const bad = [];
    for (const file of files) {
      // Comments, identifiers and search synonyms (data-keywords) are not visible text.
      const body = read(file).replace(/data-keywords="[^"]*"/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const m = body.match(BRITISH);
      if (m) bad.push(`${file}: ${m[0]}`);
    }
    assert.deepEqual(bad, []);
  });

  // Stage 5.7 Part A: messages the server sends back are visible text too.
  it("server messages use US spelling", () => {
    const BRITISH = /\b(Cancelled|cancelled\.|was cancelled|optimised|optimise\b|recognised?|colours?\b|organise|behaviour|favourite|centre\b)/;
    const ROOT = path.join(__dirname, "..");
    const files = ["services", "services/processors", "routes", "middleware", "utils"].flatMap(d =>
      fs.readdirSync(path.join(ROOT, d)).filter(n => n.endsWith(".js")).map(n => `${d}/${n}`));
    const bad = [];
    for (const file of files) {
      const code = fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const [literal] of code.matchAll(/"(?:[^"\\\n]|\\.)*"|`[^`]*`/g)) {
        const m = literal.match(BRITISH);
        if (m) bad.push(`${file}: ${m[0]}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it("every Image Compressor link opens the image compressor", () => {
    const wrong = [];
    for (const file of htmlFiles()) {
      for (const m of read(file).matchAll(/<a href="([^"]*)"[^>]*>\s*Image Compressor\s*<\/a>/g)) {
        if (m[1] !== "/compress-image") wrong.push(`${file}: ${m[1]}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  it("PDF to PNG and PDF to JPG don't promise transparency: both draw pages on white", () => {
    // pdf.js paints a white background before drawing each page (public/js/tools/pdfToImages.mjs).
    const png = text(read("pages/pdf-to-png.html"));
    const jpg = text(read("pages/pdf-to-jpg.html"));
    for (const [name, t] of [["pdf-to-png", png], ["pdf-to-jpg", jpg]]) {
      assert.doesNotMatch(t, /preserves? transparency|if you need transparency|edges and transparency/i, name);
    }
    assert.match(png, /The background is white: transparent areas in the PDF become white\./); // Stage 6.4: reworded
    assert.match(jpg, /PDF to PNG does the same, so neither keeps transparency\./);
  });
});
