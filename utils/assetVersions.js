// The asset versions the current pages actually use (Stage 5.3a), read once at startup from
// every ?v= reference in public/ HTML, JS and CSS (vendored builds excluded): page tags such
// as /js/core/icons.js?v=1 and script references such as pdfLibLoader.js loading
// /vendor/pdf-lib/pdf-lib.min.js?v=1.17.1.
// app.js gives a request the year-long immutable cache only when its ?v= is one of these.
// Any other ?v= (an old page still cached somewhere after a deploy, or a server instance
// that has not been replaced yet) gets "no-cache", so no cache can keep the wrong file
// under a versioned URL. test/assetPins.test.js checks this list against its pins.
const fs = require("fs");
const path = require("path");

const REFERENCE = /["'(](\/[A-Za-z0-9_./-]+\.[a-z0-9]+)\?v=([^"'&)\s]+)/g;

function sources(dir, skip, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== skip) sources(full, skip, out);
    } else if (/\.(html|js|mjs|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// Map: URL path -> Set of versions referenced (one per path; assetPins.test.js enforces it).
function readAssetVersions(publicDir) {
  const versions = new Map();
  for (const file of sources(publicDir, path.join(publicDir, "vendor"))) {
    for (const [, url, version] of fs.readFileSync(file, "utf8").matchAll(REFERENCE)) {
      if (!versions.has(url)) versions.set(url, new Set());
      versions.get(url).add(version);
    }
  }
  return versions;
}

function isCurrentVersion(versions, urlPath, version) {
  return Boolean(version) && Boolean(versions.get(urlPath)?.has(version));
}

module.exports = { readAssetVersions, isCurrentVersion };
