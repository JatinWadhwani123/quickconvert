// Rate limits behind Cloudflare → Render (Phase 2.5 R-11).
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

require("./helpers"); // test environment
process.env.QC_TEST_RATE_LIMITS = "1";
const express = require("express");
const { clientIp, isCloudflare } = require("../utils/clientIp");
const { createLimiter } = require("../middleware/rateLimiters");
const env = require("../config/env");
const fs = require("fs");
const path = require("path");

const fakeReq = (ip, headers = {}) => ({ ip, get: name => headers[name.toLowerCase()] });

describe("clientIp", () => {
  it("uses CF-Connecting-IP only when the peer is a Cloudflare address", () => {
    assert.equal(clientIp(fakeReq("173.245.48.7", { "cf-connecting-ip": "203.0.113.9" })), "203.0.113.9");
    assert.equal(clientIp(fakeReq("2606:4700::1", { "cf-connecting-ip": "2001:db8::5" })), "2001:db8::5");
    assert.equal(clientIp(fakeReq("::ffff:104.16.0.1", { "cf-connecting-ip": "203.0.113.9" })), "203.0.113.9");
  });

  it("ignores a forged CF-Connecting-IP sent straight to the origin", () => {
    assert.equal(clientIp(fakeReq("198.51.100.4", { "cf-connecting-ip": "203.0.113.9" })), "198.51.100.4");
  });

  it("ignores an invalid CF-Connecting-IP", () => {
    assert.equal(clientIp(fakeReq("104.16.0.1", { "cf-connecting-ip": "1.2.3.4, 5.6.7.8" })), "104.16.0.1");
    assert.equal(clientIp(fakeReq("104.16.0.1", {})), "104.16.0.1");
  });

  it("knows the Cloudflare ranges", () => {
    assert.equal(isCloudflare("162.159.1.1"), true);
    assert.equal(isCloudflare("8.8.8.8"), false);
    assert.equal(isCloudflare("not an ip"), false);
  });
});

describe("rate limiter keying (real express-rate-limit, the configured trust proxy)", () => {
  let server;
  let base;

  before(async () => {
    const app = express();
    app.set("trust proxy", env.trustProxy);
    app.get("/limited", createLimiter({ windowMs: 60_000, max: 2, message: "slow" }), (req, res) => res.json({ ok: true }));
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise(resolve => server.close(resolve)));

  // Render's proxy appends the connecting address to X-Forwarded-For.
  const hit = (edge, visitor) => fetch(`${base}/limited`, {
    headers: { "X-Forwarded-For": edge, ...(visitor ? { "CF-Connecting-IP": visitor } : {}) }
  }).then(r => r.status);

  it("counts visitors separately even when they share one Cloudflare edge", async () => {
    assert.deepEqual([await hit("172.64.1.1", "203.0.113.1"), await hit("172.64.1.1", "203.0.113.1"), await hit("172.64.1.1", "203.0.113.1")], [200, 200, 429]);
    // Another visitor on the same edge server is not affected.
    assert.equal(await hit("172.64.1.1", "203.0.113.2"), 200);
    // The same visitor through a different edge server is still limited.
    assert.equal(await hit("104.16.9.9", "203.0.113.1"), 429);
  });

  it("cannot be bypassed by rotating a forged CF-Connecting-IP against the origin", async () => {
    const results = [];
    for (let i = 0; i < 4; i += 1) results.push(await hit("198.51.100.77", `10.0.0.${i}`));
    assert.deepEqual(results, [200, 200, 429, 429]);
  });

  it("groups IPv6 visitors by /56", async () => {
    assert.equal(await hit("2606:4700::1", "2001:db8:aa00::1"), 200);
    assert.equal(await hit("2606:4700::1", "2001:db8:aa00::2"), 200);
    assert.equal(await hit("2606:4700::1", "2001:db8:aa00:ff::3"), 429);
  });
});

// Stage 5.2b: the chain measured live on 2026-12-13 (addresses replaced by examples).
// visitor → Cloudflare edge (172.68.x) → Render load balancer (10.27.x) → local proxy
// (loopback, the test's own socket) → app. Cloudflare overwrites CF-Connecting-IP and
// True-Client-IP, drops X-Real-IP, and keeps a forged X-Forwarded-For entry in front.
describe("Render's real proxy chain", () => {
  const EDGE = "172.68.10.20";
  const RENDER_LB = "10.27.30.40";

  function serve(trust) {
    const app = express();
    app.set("trust proxy", trust);
    const limiter = createLimiter({ windowMs: 60_000, max: 2, message: "slow" });
    app.get("/limited", limiter, (req, res) => res.json({ ip: req.ip, client: clientIp(req) }));
    return new Promise(resolve => {
      const server = app.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
    });
  }
  // What arrives at the app for a visitor, plus anything the visitor forged.
  const viaRender = (base, visitor, { forgedXff, forgedHeaders = {}, edge = EDGE } = {}) =>
    fetch(`${base}/limited`, { headers: {
      ...forgedHeaders,
      "X-Forwarded-For": [forgedXff, visitor, edge, RENDER_LB].filter(Boolean).join(", "),
      "CF-Connecting-IP": visitor, "True-Client-IP": visitor
    } });

  let current;
  before(async () => { current = await serve(env.trustProxy); });
  after(() => new Promise(resolve => current.server.close(resolve)));

  it("defaults to trusting only the loopback and private hops", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "config", "env.js"), "utf8");
    assert.match(source, /TRUST_PROXY: z\.string\(\)\.default\("loopback, uniquelocal"\)/);
    if (process.env.TRUST_PROXY === undefined) assert.equal(env.trustProxy, "loopback, uniquelocal");
  });

  it("before the fix (trust proxy 1) every visitor shared Render's internal address", async () => {
    const old = await serve(1);
    try {
      const a = await (await viaRender(old.base, "203.0.113.11")).json();
      const b = await (await viaRender(old.base, "203.0.113.12")).json();
      assert.equal(a.client, RENDER_LB);
      assert.equal(b.client, RENDER_LB);
    } finally {
      await new Promise(resolve => old.server.close(resolve));
    }
  });

  it("now sees the Cloudflare edge as the peer and the visitor as the client", async () => {
    const body = await (await viaRender(current.base, "203.0.113.21")).json();
    assert.deepEqual(body, { ip: EDGE, client: "203.0.113.21" });
  });

  it("counts each visitor separately, and the same visitor across edges together", async () => {
    const s = v => viaRender(current.base, v).then(r => r.status);
    assert.deepEqual([await s("203.0.113.31"), await s("203.0.113.31"), await s("203.0.113.31")], [200, 200, 429]);
    assert.equal(await s("203.0.113.32"), 200);
    assert.equal((await viaRender(current.base, "203.0.113.31", { edge: "104.16.9.9" })).status, 429);
  });

  it("ignores forged X-Forwarded-For entries, True-Client-IP and X-Real-IP", async () => {
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await viaRender(current.base, "203.0.113.41", {
        forgedXff: `198.51.100.${i}`,
        forgedHeaders: { "X-Real-IP": `198.51.100.${50 + i}` }
      });
      statuses.push(res.status);
      if (i === 0) assert.equal((await res.json()).client, "203.0.113.41");
    }
    assert.deepEqual(statuses, [200, 200, 429, 429]);
  });

  it("ignores CF-Connecting-IP when the nearest public hop is not Cloudflare", async () => {
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${current.base}/limited`, { headers: {
        "X-Forwarded-For": `198.51.100.99, ${RENDER_LB}`, "CF-Connecting-IP": `203.0.113.${60 + i}`, "True-Client-IP": `203.0.113.${70 + i}`
      } });
      statuses.push(res.status);
      if (i === 0) assert.equal((await res.json()).client, "198.51.100.99");
    }
    assert.deepEqual(statuses, [200, 200, 429, 429]);
  });

  it("groups IPv6 visitors by /56 through the real chain", async () => {
    const s = v => viaRender(current.base, v, { edge: "2606:4700::10" }).then(r => r.status);
    assert.equal(await s("2001:db8:bb00::1"), 200);
    assert.equal(await s("2001:db8:bb00::2"), 200);
    assert.equal(await s("2001:db8:bb00:ff::3"), 429);
    assert.equal(await s("2001:db8:cc00::1"), 200);
  });
});

describe("rate limit values and windows are unchanged", () => {
  it("global 600/15 min, auth 30/15 min, reset 20/15 min, upload 60/15 min, contact 10/hour", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "middleware", "rateLimiters.js"), "utf8").replace(/\r\n/g, "\n");
    const limits = [...source.matchAll(/const (\w+) = createLimiter\(\{\n\s+windowMs: ([^,]+),\n\s+max: (\d+),/g)].map(m => [m[1], m[2], Number(m[3])]);
    assert.deepEqual(limits, [
      ["globalLimiter", "15 * 60 * 1000", 600],
      ["authLimiter", "15 * 60 * 1000", 30],
      ["resetLimiter", "15 * 60 * 1000", 20],
      ["uploadLimiter", "15 * 60 * 1000", 60],
      ["contactLimiter", "60 * 60 * 1000", 10]
    ]);
  });
});
