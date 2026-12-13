// Stage 5.2: one URL per page and one host for the site.
// - Trailing-slash and uppercase variants of a known page answer with ONE 301 to the
//   clean URL (query kept); real pages, unknown paths and non-GET requests are untouched.
// - canonicalHost: in production, other host names (e.g. *.onrender.com) get a 301 to
//   the same path on https://quickconvert.online; health checks answer on every host.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");

const { startServer } = require("./helpers");
const { PAGES } = require("../routes/pageRoutes");
const { canonicalHost, CANONICAL_ORIGIN } = require("../middleware/canonicalHost");

// A raw request, so the Host header can be set.
function request(base, { method = "GET", path = "/", host } = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, method, path, headers: host ? { Host: host } : {} }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end();
  });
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
