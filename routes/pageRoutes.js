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
  "/pages/index.html": "/"
};

function redirectTo(target) {
  return (req, res) => {
    const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
    res.redirect(301, target + query);
  };
}

for (const [from, to] of Object.entries(REDIRECTS)) router.get(from, redirectTo(to));

// /pages/<name>.html → clean URL (duplicate content otherwise).
for (const [route, file] of Object.entries(PAGES)) {
  if (route !== "/") router.get(`/pages/${file}`, redirectTo(route));
}

for (const [route, file] of Object.entries(PAGES)) router.get(route, sendPage(file));

module.exports = router;
module.exports.PAGES = PAGES;
module.exports.REDIRECTS = REDIRECTS;
