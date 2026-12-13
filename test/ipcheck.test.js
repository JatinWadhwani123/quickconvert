// Stage 5.2b (temporary): the /api/_ipcheck diagnostic. It must not exist unless
// IPCHECK_ENABLED=true, must show the caller only their own request, must never be
// cached or logged, and must be rate limited.
const { startServer } = require("./helpers");
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const pino = require("pino");

const { ipcheck, PATH } = require("../routes/ipcheck");

describe("ipcheck in the real app (flag unset)", () => {
  let base;
  let close;
  before(async () => {
    ({ base, close } = await startServer());
  });
  after(async () => {
    await close();
    await require("../services/jobPool").getPool().close();
  });

  it("is off by default: 404", async () => {
    assert.equal(require("../config/env").IPCHECK_ENABLED, false);
    const res = await fetch(base + PATH);
    assert.equal(res.status, 404);
  });
});

describe("ipcheck when enabled", () => {
  let base;
  let server;
  before(async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use(ipcheck({ enabled: true }));
    await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  it("shows the caller's own request view, never cached", async () => {
    const res = await fetch(base + PATH, { headers: { "X-Forwarded-For": "198.51.100.7", "CF-Connecting-IP": "203.0.113.9", "X-Real-IP": "192.0.2.5" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ["chosen", "headerNames", "headers", "note", "rateLimitKey", "reqIp", "socket"]);
    assert.equal(body.headers["x-forwarded-for"], "198.51.100.7");
    assert.equal(body.headers["cf-connecting-ip"], "203.0.113.9");
    assert.equal(body.headers["x-real-ip"], "192.0.2.5");
    // A non-Cloudflare peer's CF-Connecting-IP is not trusted (current clientIp.js).
    assert.equal(body.chosen, body.reqIp);
    assert.ok(body.headerNames.includes("host"));
  });

  it("is rate limited (10 per 15 minutes), and the 429 is not cached either", async () => {
    const saved = process.env.QC_TEST_RATE_LIMITS;
    process.env.QC_TEST_RATE_LIMITS = "1";
    try {
      const app = express();
      app.use(ipcheck({ enabled: true }));
      const s = await new Promise(resolve => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
      const url = `http://127.0.0.1:${s.address().port}${PATH}`;
      const statuses = [];
      let last;
      for (let i = 0; i < 11; i++) { last = await fetch(url); statuses.push(last.status); }
      s.close();
      assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
      assert.equal(last.headers.get("cache-control"), "no-store");
    } finally {
      if (saved === undefined) delete process.env.QC_TEST_RATE_LIMITS;
      else process.env.QC_TEST_RATE_LIMITS = saved;
    }
  });

  it("does not exist when the flag is off", async () => {
    const app = express();
    app.use(ipcheck({ enabled: false }));
    app.use((req, res) => res.status(404).end());
    const s = await new Promise(resolve => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
    const res = await fetch(`http://127.0.0.1:${s.address().port}${PATH}`);
    s.close();
    assert.equal(res.status, 404);
  });
});

describe("request logging", () => {
  it("never logs /api/_ipcheck, while other requests are still logged", async () => {
    const lines = [];
    const logger = pino({ level: "info" }, { write: line => lines.push(line) });
    // helpers.js turns request logs off for tests; turn them on for this app only.
    const env = require("../config/env");
    const saved = env.ENABLE_REQUEST_LOGS;
    env.ENABLE_REQUEST_LOGS = true;
    let app;
    try {
      app = require("../app").createApp({ logger });
    } finally {
      env.ENABLE_REQUEST_LOGS = saved;
    }
    const s = await new Promise(resolve => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
    const base = `http://127.0.0.1:${s.address().port}`;
    await (await fetch(base + PATH + "?x=1")).arrayBuffer();
    await (await fetch(base + "/api/limits")).arrayBuffer();
    await new Promise(resolve => s.close(resolve));
    const all = lines.join("");
    assert.match(all, /\/api\/limits/, "ordinary requests are logged");
    assert.doesNotMatch(all, /_ipcheck/, "the diagnostic is not logged");
  });
});
