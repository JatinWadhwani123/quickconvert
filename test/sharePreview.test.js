// Stage 5.8: share previews (WhatsApp, LinkedIn, X, Facebook).
// - Every public page (the sitemap's URLs) has the full Open Graph set plus twitter:card,
//   copied from the page itself: og:title = <title>, og:description = meta description,
//   og:url = canonical. No other wording.
// - One shared image, public/images/share/quickconvert-share-v1.png: 1200 x 630 PNG without
//   alpha, under 300 KB. A new design gets a new file name (v2), so cached copies are replaced.
// - Private and noindex pages carry no og:/twitter: tags.
// - Home: consent.js stays the first script and the AdSense line stays as it was.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { startServer } = require("./helpers");

const ROOT = path.join(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const IMAGE_PATH = "/images/share/quickconvert-share-v1.png";
const IMAGE_URL = `https://quickconvert.online${IMAGE_PATH}`;
const ALT = "QuickConvert logo and name with the line: Free PDF and image tools";
const PRIVATE = ["pages/login.html", "pages/register.html", "pages/dashboard.html", "pages/join-team.html", "pages/404.html"];

const decode = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const headOf = html => html.match(/<head>[\s\S]*?<\/head>/)[0];
// All og:*/twitter:* meta tags in <head>, as [key, decoded content] pairs in order.
const shareTags = html => [...headOf(html).matchAll(/<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)">/g)].map(m => [m[1], decode(m[2])]);

function htmlFiles(dir = PUBLIC, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "vendor") htmlFiles(full, out); } else if (e.name.endsWith(".html")) out.push(full);
  }
  return out;
}

const sitemap = fs.readFileSync(path.join(PUBLIC, "sitemap.xml"), "utf8").match(/<loc>[^<]+<\/loc>/g).map(s => s.slice(5, -6));
const byCanonical = new Map();
for (const file of htmlFiles()) {
  const m = fs.readFileSync(file, "utf8").match(/<link rel="canonical" href="([^"]+)">/);
  if (m) byCanonical.set(m[1], path.relative(PUBLIC, file).replace(/\\/g, "/"));
}

describe("share previews (Stage 5.8)", () => {
  it("every sitemap page has the full tag set exactly once, copied from the page itself", () => {
    assert.equal(sitemap.length, 36); // Stage 6.7: three new articles. Stage 6.8: three more
    for (const url of sitemap) {
      const rel = byCanonical.get(url);
      assert.ok(rel, `${url}: page file`);
      const html = fs.readFileSync(path.join(PUBLIC, rel), "utf8");
      const title = decode(html.match(/<title>([^<]+)<\/title>/)[1].trim());
      const description = decode(html.match(/<meta name="description"\s+content="([^"]*)"/)[1]);
      const article = rel.startsWith("blog/") && rel !== "blog/index.html";
      assert.deepEqual(shareTags(html), [
        ["og:type", article ? "article" : "website"],
        ["og:site_name", "QuickConvert"],
        ["og:locale", "en_US"],
        ["og:title", title],
        ["og:description", description],
        ["og:url", url],
        ["og:image", IMAGE_URL],
        ["og:image:type", "image/png"],
        ["og:image:width", "1200"],
        ["og:image:height", "630"],
        ["og:image:alt", ALT],
        ["twitter:card", "summary_large_image"]
      ], rel);
    }
  });

  it("the 8 blog articles are og:type article, every other page website", () => {
    const articles = sitemap.filter(url => shareTags(fs.readFileSync(path.join(PUBLIC, byCanonical.get(url)), "utf8")).some(([k, v]) => k === "og:type" && v === "article"));
    assert.equal(articles.length, 11);
    assert.ok(articles.every(url => /\/blog\/[a-z0-9-]+\.html$/.test(url)), articles.join(" "));
  });

  it("private and noindex pages have no share tags", () => {
    for (const rel of [...PRIVATE.map(p => path.join(PUBLIC, p)), path.join(ROOT, "views", "error.html")]) {
      const html = fs.readFileSync(rel, "utf8");
      assert.match(html, /<meta name="robots" content="noindex/, `${rel}: noindex`);
      assert.doesNotMatch(html, /<meta (?:property|name)="(?:og|twitter):/, `${rel}: no share tags`);
    }
  });

  it("the image is a 1200 x 630 PNG without alpha, under 300 KB", async () => {
    const file = path.join(PUBLIC, IMAGE_PATH);
    const meta = await sharp(file).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.width, 1200);
    assert.equal(meta.height, 630);
    assert.equal(meta.hasAlpha, false);
    assert.ok(fs.statSync(file).size < 300 * 1024, `size ${fs.statSync(file).size}`);
  });

  it("Home: consent.js first, the AdSense line unchanged, one set of share tags", () => {
    const html = fs.readFileSync(path.join(PUBLIC, "pages", "index.html"), "utf8");
    const scripts = [...headOf(html).matchAll(/<script\b[^>]*>/g)].map(m => m[0]);
    assert.equal(scripts[0], '<script src="/js/core/consent.js?v=1">');
    assert.equal(scripts[1], '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-8808252580433469" crossorigin="anonymous">');
    assert.equal(html.match(/property="og:title"/g).length, 1);
    // The old tags are gone (the Organization schema's logo.png is not a share tag and stays).
    assert.doesNotMatch(html, /<meta [^>]*(twitter:(title|description|image)|content="https:\/\/quickconvert\.online\/logo\.png")/);
  });

  describe("served by the app", () => {
    let base, close;
    before(async () => { ({ base, close } = await startServer()); });
    after(async () => { await close(); });

    it("the image is served as image/png, byte for byte", async () => {
      const res = await fetch(base + IMAGE_PATH);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), fs.readFileSync(path.join(PUBLIC, IMAGE_PATH)));
    });

    it("served pages carry the tags (Home, a tool page, an article)", async () => {
      for (const p of ["/", "/compress-pdf", "/blog/how-to-merge-pdf-files-online.html"]) {
        const html = await (await fetch(base + p)).text();
        const tags = Object.fromEntries(shareTags(html));
        assert.equal(tags["og:url"], `https://quickconvert.online${p}`, p);
        assert.equal(tags["og:image"], IMAGE_URL, p);
      }
    });
  });
});
