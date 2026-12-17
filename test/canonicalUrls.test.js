// Stage 5.2: one URL per page and one host for the site.
// - Trailing-slash and uppercase variants of a known page answer with ONE 301 to the
//   clean URL (query kept); real pages, unknown paths and non-GET requests are untouched.
// - canonicalHost: in production, other host names (e.g. *.onrender.com) get a 301 to
//   the same path on https://quickconvert.online; health checks answer on every host.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const express = require("express");

const { startServer } = require("./helpers");
const { PAGES, REDIRECTS } = require("../routes/pageRoutes");
const { canonicalHost, CANONICAL_ORIGIN } = require("../middleware/canonicalHost");

// A raw request, so the Host header can be set.
function rawRequest(base, { method = "GET", path = "/", host } = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, method, path, headers: host ? { Host: host } : {} }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, cache: res.headers["cache-control"] }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function request(base, options) {
  const { status, location } = await rawRequest(base, options);
  return { status, location };
}

describe("page URL variants (full app)", () => {
  let base;
  let close;
  before(async () => {
    ({ base, close } = await startServer());
  });
  after(async () => {
    await close();
    await require("../services/jobPool").getPool().close();
  });

  it("every page's trailing-slash and uppercase variants answer one 301 to the clean URL", async () => {
    const bad = [];
    for (const route of Object.keys(PAGES).filter(r => r !== "/")) {
      for (const variant of [`${route}/`, route.toUpperCase(), `${route.toUpperCase()}/`]) {
        const res = await request(base, { path: variant });
        if (res.status !== 301 || res.location !== route) bad.push(`${variant} → ${res.status} ${res.location}`);
      }
      const clean = await request(base, { path: route });
      if (clean.status !== 200) bad.push(`${route} → ${clean.status}`);
    }
    assert.deepEqual(bad, []);
  });

  it("keeps the query, goes straight to the final URL, and leaves other paths alone", async () => {
    assert.deepEqual(await request(base, { path: "/Compress-PDF/?from=mail&x=1" }), { status: 301, location: "/compress-pdf?from=mail&x=1" });
    // Old aliases and /pages/ files: one hop to the final page, not alias → alias → page.
    assert.deepEqual(await request(base, { path: "/Converter/" }), { status: 301, location: "/image-to-pdf" });
    assert.deepEqual(await request(base, { path: "/Pages/Compress-PDF.html" }), { status: 301, location: "/compress-pdf" });
    assert.deepEqual(await request(base, { path: "/pages/merge-pdf.html" }), { status: 301, location: "/merge-pdf" });
    assert.equal((await request(base, { path: "/" })).status, 200);
    assert.equal((await request(base, { path: "/no-such-page/" })).status, 404);
    assert.equal((await request(base, { path: "/health" })).status, 200);
    // Only GET and HEAD are redirected.
    assert.deepEqual(await request(base, { method: "HEAD", path: "/rotate-pdf/" }), { status: 301, location: "/rotate-pdf" });
    assert.notEqual((await request(base, { method: "POST", path: "/Compress-PDF/" })).status, 301);
  });

  // Stage 6.2: four pages merged into three others.
  const MERGED = {
    "/jpg-to-pdf": "/image-to-pdf",
    "/compress-pdf-to-100kb": "/compress-pdf#target-100kb",
    "/compress-pdf-to-200kb": "/compress-pdf#target-200kb"
  };
  const GMAIL = "/blog/reduce-pdf-size-for-gmail";
  const EMAIL = "/blog/how-to-compress-pdf-for-email.html";

  it("every form of a merged page's old URL is one 301 to the final page, kept for an hour at most", async () => {
    const forms = Object.entries(MERGED).flatMap(([from, to]) => [from, `${from}.html`, `/pages${from}.html`].map(f => [f, to]));
    forms.push([GMAIL, EMAIL], [`${GMAIL}.html`, EMAIL]);
    for (const [from, to] of forms) {
      for (const variant of [from, `${from}/`, from.toUpperCase(), `${from.toUpperCase()}/`]) {
        const res = await rawRequest(base, { path: variant });
        assert.deepEqual(res, { status: 301, location: to, cache: "public, max-age=3600" }, variant);
      }
      const [page, fragment] = to.split("#");
      const query = await request(base, { path: `${from}?from=mail&x=1` });
      assert.equal(query.location, `${page}?from=mail&x=1${fragment ? `#${fragment}` : ""}`, "the query goes before the fragment");
      assert.equal((await request(base, { path: page })).status, 200, `${page} answers`);
    }
  });

  it("no redirect leads to another redirect, so there are no chains or loops", async () => {
    for (const [from, to] of Object.entries(REDIRECTS)) {
      const page = to.split("#")[0];
      assert.ok(!(page in REDIRECTS), `${from} → ${to}`);
      assert.equal((await request(base, { path: page })).status, 200, `${from} → ${page}`);
    }
  });

  it("no page, script or sitemap entry links to a redirected URL", async () => {
    const root = path.join(__dirname, "..");
    const files = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "vendor") walk(full); } else if (/\.(html|js|mjs|xml|json|txt)$/.test(entry.name)) files.push(full);
      }
    })(path.join(root, "public"));
    files.push(path.join(root, "views", "error.html"));
    const links = new Map();
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      const found = [
        ...source.matchAll(/(?:href|content)="(?:https:\/\/quickconvert\.online)?(\/[^"?#\s]*)/g),
        ...source.matchAll(/<loc>https:\/\/quickconvert\.online([^<]*)/g),
        ...source.matchAll(/"https:\/\/quickconvert\.online(\/[^"?#]*)/g),
        ...(/\.m?js$/.test(file) ? source.matchAll(/(?:href: |", )"(\/[^"?#]*)/g) : [])
      ];
      // Not pages: the API calls of the scripts, and Google sign-in, which redirects to Google.
      for (const [, url] of found) if (url && !/^\/(api|auth)\//.test(url) && !/\.(css|js|mjs|png|ico|svg|webmanifest)$/.test(url)) links.set(url, path.relative(root, file));
    }
    assert.ok(links.size >= 30, `${links.size} different links`);
    for (const [url, file] of links) {
      const res = await request(base, { path: url });
      assert.ok(res.status !== 301 && res.status !== 302, `${file} links to ${url}, which redirects to ${res.location}`);
      assert.notEqual(res.status, 404, `${file} links to ${url}`);
    }
  });

  it("outside production the host redirect is off (local and test servers keep working)", async () => {
    const res = await request(base, { path: "/compress-pdf", host: "quickconvert-kwxj.onrender.com" });
    assert.equal(res.status, 200);
  });
});

describe("canonicalHost middleware", () => {
  function serve(options) {
    const app = express();
    app.use(canonicalHost(options));
    app.all(/.*/, (req, res) => res.status(200).send("ok"));
    return new Promise(resolve => {
      const server = app.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${server.address().port}`, server }));
    });
  }
  let on;
  let off;
  before(async () => {
    on = await serve({ enabled: true });
    off = await serve({ enabled: false });
  });
  after(() => {
    on.server.close();
    off.server.close();
  });

  it("sends another host to the same path and query on the canonical site", async () => {
    assert.equal(CANONICAL_ORIGIN, "https://quickconvert.online");
    assert.deepEqual(await request(on.base, { path: "/compress-pdf?x=1", host: "quickconvert-kwxj.onrender.com" }),
      { status: 301, location: "https://quickconvert.online/compress-pdf?x=1" });
    assert.deepEqual(await request(on.base, { method: "HEAD", path: "/blog/a.html", host: "www.quickconvert.online" }),
      { status: 301, location: "https://quickconvert.online/blog/a.html" });
    // The target never comes from the request.
    const evil = await request(on.base, { path: "/", host: "evil.example" });
    assert.equal(evil.location, "https://quickconvert.online/");
  });

  it("leaves the canonical host, health checks and non-GET requests alone", async () => {
    assert.equal((await request(on.base, { path: "/compress-pdf", host: "quickconvert.online" })).status, 200);
    assert.equal((await request(on.base, { path: "/compress-pdf", host: "QuickConvert.Online" })).status, 200);
    for (const path of ["/health", "/health/ready"]) {
      assert.equal((await request(on.base, { path, host: "quickconvert-kwxj.onrender.com" })).status, 200, path);
    }
    assert.equal((await request(on.base, { method: "POST", path: "/api/x", host: "quickconvert-kwxj.onrender.com" })).status, 200);
  });

  it("does nothing when switched off", async () => {
    assert.equal((await request(off.base, { path: "/compress-pdf", host: "quickconvert-kwxj.onrender.com" })).status, 200);
  });

  it("is on by default in production and can be switched off with CANONICAL_REDIRECT=false", () => {
    const app = require("fs").readFileSync(require.resolve("../app.js"), "utf8");
    assert.match(app, /app\.use\(canonicalHost\(\{ enabled: env\.isProduction && env\.CANONICAL_REDIRECT \}\)\);/);
    const env = require("../config/env");
    assert.equal(env.CANONICAL_REDIRECT, process.env.CANONICAL_REDIRECT === undefined ? true : env.CANONICAL_REDIRECT);
  });
});
