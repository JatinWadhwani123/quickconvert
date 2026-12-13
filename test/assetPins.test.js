// Stage 5.5: versioned assets (?v=…) are cached for a year, immutable (app.js), so a
// versioned file must never change without a new ?v=. This test pins each one:
// - every versioned reference in public/ (pages, blog, scripts, CSS) uses ONE ?v= value;
// - each referenced file exists, and its version and SHA-256 match test/assetPins.json;
// - every pin is still referenced (no stale pins).
// Changed a versioned file? Bump its ?v= everywhere it is referenced, then update its
// entry in assetPins.json (version and sha256) in the same change.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const PINS = JSON.parse(fs.readFileSync(path.join(__dirname, "assetPins.json"), "utf8"));
const { readAssetVersions } = require("../utils/assetVersions");

// Files that may reference assets: HTML, JS and CSS under public/, except vendored builds.
function sources(dir = PUBLIC, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full !== path.join(PUBLIC, "vendor")) sources(full, out);
    } else if (/\.(html|js|mjs|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// "/js/core/icons.js?v=1" in a src/href attribute, a JS string or a CSS url(…).
function references() {
  const found = new Map(); // path -> Map(version -> [files])
  for (const file of sources()) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/["'(](\/[A-Za-z0-9_./-]+\.[a-z0-9]+)\?v=([^"'&)\s]*)/g)) {
      const [, url, version] = m;
      if (!found.has(url)) found.set(url, new Map());
      const versions = found.get(url);
      if (!versions.has(version)) versions.set(version, []);
      versions.get(version).push(path.relative(PUBLIC, file).replace(/\\/g, "/"));
    }
  }
  return found;
}
// Line endings are normalized first: a Windows checkout may turn LF into CRLF (core.autocrlf),
// which changes no content that is served from the repository as committed.
const sha256 = file => crypto.createHash("sha256").update(fs.readFileSync(file).toString("latin1").replace(/\r\n/g, "\n"), "latin1").digest("hex");

describe("versioned assets (Stage 5.5)", () => {
  const found = references();

  it("finds the versioned assets the pages use", () => {
    assert.ok(found.size >= 25, `only ${found.size} versioned assets found`);
    for (const url of ["/css/style.css", "/js/core/icons.js", "/js/core/pdfLibLoader.js", "/vendor/pdf-lib/pdf-lib.min.js"]) {
      assert.ok(found.has(url), `${url} is referenced with ?v=`);
    }
  });

  it("every versioned asset is referenced with exactly one ?v= value", () => {
    const conflicts = [...found].filter(([, versions]) => versions.size !== 1)
      .map(([url, versions]) => `${url}: ${[...versions].map(([v, files]) => `v=${v} in ${files.join(", ")}`).join("; ")}`);
    assert.deepEqual(conflicts, []);
    const empty = [...found].filter(([, versions]) => versions.has("")).map(([url]) => url);
    assert.deepEqual(empty, [], "no empty ?v=");
  });

  it("every versioned file exists and matches its pinned version and SHA-256", () => {
    const problems = [];
    for (const [url, versions] of found) {
      const version = [...versions.keys()][0];
      const file = path.join(PUBLIC, ...url.split("/").filter(Boolean));
      const pin = PINS[url];
      if (!fs.existsSync(file)) { problems.push(`${url}: no such file under public/`); continue; }
      if (!pin) { problems.push(`${url}?v=${version}: not pinned in test/assetPins.json`); continue; }
      if (pin.v !== version) problems.push(`${url}: referenced as v=${version}, pinned as v=${pin.v}`);
      const actual = sha256(file);
      if (pin.sha256 !== actual) problems.push(`${url}?v=${version}: the file changed (sha256 ${actual.slice(0, 12)}…, pinned ${pin.sha256.slice(0, 12)}…). Bump its ?v= and update the pin.`);
    }
    assert.deepEqual(problems, []);
  });

  it("the server's list of current versions (utils/assetVersions.js) is exactly the pinned list", () => {
    const server = Object.fromEntries([...readAssetVersions(PUBLIC)].map(([url, versions]) => [url, [...versions].sort().join(",")]));
    const pinned = Object.fromEntries(Object.entries(PINS).map(([url, pin]) => [url, pin.v]));
    assert.deepEqual(server, pinned);
    assert.equal(server["/vendor/pdf-lib/pdf-lib.min.js"], "1.17.1", "found inside pdfLibLoader.js");
  });

  it("every pin is still referenced", () => {
    assert.deepEqual(Object.keys(PINS).filter(url => !found.has(url)), []);
  });

  it("pdf-lib's version in its URL is the installed pdf-lib version", () => {
    const installed = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", "pdf-lib", "package.json"), "utf8")).version;
    assert.deepEqual([...found.get("/vendor/pdf-lib/pdf-lib.min.js").keys()], [installed]);
  });
});
