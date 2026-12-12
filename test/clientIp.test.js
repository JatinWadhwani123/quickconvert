// Rate limits behind Cloudflare → Render (Phase 2.5 R-11).
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

require("./helpers"); // test environment
process.env.QC_TEST_RATE_LIMITS = "1";
const express = require("express");
const { clientIp, isCloudflare } = require("../utils/clientIp");
const { createLimiter } = require("../middleware/rateLimiters");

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

describe("rate limiter keying (real express-rate-limit, trust proxy 1)", () => {
  let server;
  let base;

  before(async () => {
    const app = express();
    app.set("trust proxy", 1);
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
