// Stage 5.2c: a server error on a page load shows views/error.html (self-contained, no
// scripts, analytics, ads or consent code; never cached or indexed). API requests and
// scripts asking for JSON keep the JSON error body.
require("./isolatedUploads");
require("./helpers"); // test environment (config/env.js needs it before the error handler loads)
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const express = require("express");

const { errorHandler } = require("../middleware/errorHandler");
const { unavailable } = require("../utils/httpError");

const PAGE = path.join(__dirname, "..", "views", "error.html");

describe("views/error.html", () => {
  const html = fs.readFileSync(PAGE, "utf8");

  it("is small and self-contained: no scripts, analytics, ads, consent code or external styles", () => {
    assert.ok(fs.statSync(PAGE).size < 5 * 1024, `${fs.statSync(PAGE).size} bytes`);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /googletagmanager|gtag|adsbygoogle|googlesyndication|consent\.js|analytics\.js/i);
    assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
    assert.doesNotMatch(html, /https?:\/\//i, "no third-party URLs");
  });

  it("is not indexed and uses the Phase 3 colors", () => {
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.match(html, /<html lang="en">/);
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1);
    for (const color of ["#0B6B6D", "#F4B740", "#F7F5F0", "#14181F"]) assert.ok(html.includes(color), color);
    assert.match(html, /href="\/"/);
    assert.match(html, /href="\/login"/);
  });

  it("lives outside public/, so it is never served as a page of its own", () => {
    assert.equal(fs.existsSync(path.join(__dirname, "..", "public", "error.html")), false);
    assert.equal(fs.existsSync(path.join(__dirname, "..", "public", "pages", "error.html")), false);
  });
});

describe("errorHandler: page loads get the error page, API calls keep JSON", () => {
  let server, base;
  before(async () => {
    const app = express();
    app.get("/boom", () => { throw new Error("simulated failure with a secret path C:/internal"); });
    app.get("/down", (req, res, next) => next(unavailable("Accounts are temporarily unavailable.", "DATABASE_UNAVAILABLE", 30)));
    app.get("/api/boom", () => { throw new Error("simulated failure"); });
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise(resolve => server.close(resolve)));

  const page = route => fetch(base + route, { headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });

  it("an unexpected 500 on a page load returns the error page, not cached and not indexed", async () => {
    const res = await page("/boom");
    assert.equal(res.status, 500);
    assert.match(res.headers.get("content-type"), /^text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    const body = await res.text();
    assert.match(body, /<h1>Something went wrong<\/h1>/);
    assert.doesNotMatch(body, /simulated|secret|C:\/internal|INTERNAL_SERVER_ERROR/);
  });

  it("a 503 on a page load also gets the page, keeping Retry-After", async () => {
    const res = await page("/down");
    assert.equal(res.status, 503);
    assert.match(res.headers.get("content-type"), /^text\/html/);
    assert.equal(res.headers.get("retry-after"), "30");
  });

  it("API routes and requests that ask for JSON keep the JSON error", async () => {
    for (const [route, accept] of [["/api/boom", "text/html"], ["/boom", "application/json"]]) {
      const res = await fetch(base + route, { headers: { Accept: accept } });
      assert.equal(res.status, 500, route);
      assert.match(res.headers.get("content-type"), /^application\/json/);
      assert.deepEqual(await res.json(), { error: { code: "INTERNAL_SERVER_ERROR", message: "Something went wrong. Please try again." }, msg: "Something went wrong. Please try again." });
    }
  });
});
