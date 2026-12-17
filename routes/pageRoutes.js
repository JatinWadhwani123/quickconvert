const express = require("express");
const path = require("path");

const router = express.Router();
const pagesDir = path.join(__dirname, "..", "public", "pages");

// Pages that must never be cached or indexed.
const PRIVATE_PAGES = new Set(["login.html", "register.html", "dashboard.html", "join-team.html"]);

function sendPage(file) {
  return (req, res) => {
    if (PRIVATE_PAGES.has(file)) {
      res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    } else {
      res.set("Cache-Control", "public, max-age=300");
    }
    res.sendFile(path.join(pagesDir, file));
  };
}

const PAGES = {
  "/": "index.html",
  "/login": "login.html",
  "/register": "register.html",
  "/dashboard": "dashboard.html",
  "/join-team": "join-team.html",
  "/image-to-pdf": "image-to-pdf.html",
  "/compress-pdf": "compress-pdf.html",
  "/compress-image": "compress-image.html",
  "/compress-image-to-20kb": "compress-image-to-20kb.html",
  "/compress-image-to-50kb": "compress-image-to-50kb.html",
  "/compress-image-to-100kb": "compress-image-to-100kb.html",
  "/merge-pdf": "merge-pdf.html",
  "/split-pdf": "split-pdf.html",
  "/rotate-pdf": "rotate-pdf.html",
  "/organize-pdf": "organize-pdf.html",
  "/add-page-numbers": "add-page-numbers.html",
  "/add-watermark": "add-watermark.html",
  "/pdf-to-jpg": "pdf-to-jpg.html",
  "/pdf-to-png": "pdf-to-png.html",
  "/pdf-to-word": "pdf-to-word.html",
  "/word-to-pdf": "word-to-pdf.html",
  "/image-resizer": "image-resizer.html",
  "/about": "about.html",
  "/contact": "contact.html",
  "/privacy": "privacy.html",
  "/terms": "terms.html",
  "/disclaimer": "disclaimer.html"
};

// Permanent redirects for duplicate and retired URLs (keeps ranking signals and old links).
const REDIRECTS = {
  "/pdf-compressor": "/compress-pdf",
  "/resize-image": "/image-resizer",
  "/compressor": "/compress-image",
  "/merger": "/merge-pdf",
  "/converter": "/image-to-pdf",
  "/pages/compress-pdf.html": "/compress-pdf",
  "/pages/pdf-compressor.html": "/compress-pdf",
  "/pages/image-resizer.html": "/image-resizer",
  "/pages/index.html": "/",
  // Stage 6.2: pages merged into another page. #target-… selects the size target there.
  "/jpg-to-pdf": "/image-to-pdf",
  "/jpg-to-pdf.html": "/image-to-pdf",
  "/pages/jpg-to-pdf.html": "/image-to-pdf",
  "/compress-pdf-to-100kb": "/compress-pdf#target-100kb",
  "/compress-pdf-to-100kb.html": "/compress-pdf#target-100kb",
  "/pages/compress-pdf-to-100kb.html": "/compress-pdf#target-100kb",
  "/compress-pdf-to-200kb": "/compress-pdf#target-200kb",
  "/compress-pdf-to-200kb.html": "/compress-pdf#target-200kb",
  "/pages/compress-pdf-to-200kb.html": "/compress-pdf#target-200kb",
  "/blog/reduce-pdf-size-for-gmail.html": "/blog/how-to-compress-pdf-for-email.html",
  "/blog/reduce-pdf-size-for-gmail": "/blog/how-to-compress-pdf-for-email.html",
  // The blog index is served from public/blog/index.html at /blog/ (express.static;
  // /blog gets one 301 to /blog/ from there).
  "/blog/index.html": "/blog/"
};

// Cached for an hour only: browsers may otherwise keep a 301 for much longer, which would
// make a redirect hard to undo. The query goes before a #fragment in the target.
function redirectTo(target) {
  const [pathname, fragment] = target.split("#");
  return (req, res) => {
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    res.set("Cache-Control", "public, max-age=3600");
    res.redirect(301, pathname + query + (fragment ? `#${fragment}` : ""));
  };
}

// One URL per page. Express matches routes case-insensitively and ignores a trailing
// slash, so /Compress-PDF and /compress-pdf/ would otherwise answer 200 as copies.
// Any such variant of a known path gets one 301 straight to its final clean URL.
const CANONICAL = new Map();
for (const route of Object.keys(PAGES)) CANONICAL.set(route, route);
for (const [from, to] of Object.entries(REDIRECTS)) CANONICAL.set(from, to);
for (const [route, file] of Object.entries(PAGES)) if (route !== "/") CANONICAL.set(`/pages/${file}`, route);

router.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const clean = req.path.replace(/\/+$/, "").toLowerCase() || "/";
  if (clean === req.path || !CANONICAL.has(clean)) return next();
  redirectTo(CANONICAL.get(clean))(req, res);
});

for (const [from, to] of Object.entries(REDIRECTS)) router.get(from, redirectTo(to));

// /pages/<name>.html → clean URL (duplicate content otherwise).
for (const [route, file] of Object.entries(PAGES)) {
  if (route !== "/") router.get(`/pages/${file}`, redirectTo(route));
}

for (const [route, file] of Object.entries(PAGES)) router.get(route, sendPage(file));

module.exports = router;
module.exports.PAGES = PAGES;
module.exports.REDIRECTS = REDIRECTS;
