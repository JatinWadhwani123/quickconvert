// Stage 8.2: alert emails (utils/alerts.js), the database watch (utils/dbWatch.js),
// the error-handler wiring and pdf-lib's parser warnings. The mailer is never called
// for real: every test uses a stub, and the address is a placeholder.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const helpers = require("./helpers");
const { createAlerts, getAlerts, indexFindingNames, PER_TYPE_MS, DAILY_CAP, SUBJECT_PREFIX } = require("../utils/alerts");
const { createDbWatch } = require("../utils/dbWatch");

const TO = "alerts@example.invalid";
const MIN = 60 * 1000;

function harness() {
  let clock = Date.parse("2026-12-15T10:00:00Z");
  const sent = [];
  const logs = [];
  const logger = { info: (o, m) => logs.push(["info", o, m]), warn: (o, m) => logs.push(["warn", o, m]) };
  const alerts = createAlerts({ to: TO, send: async message => { sent.push(message); }, logger, now: () => clock, commit: "abcdef1234", instance: "test-instance" });
  return { alerts, sent, logs, tick: ms => { clock += ms; } };
}

describe("alert emails", () => {
  it("are off without ALERT_EMAIL (the test environment has none)", async () => {
    assert.equal(process.env.ALERT_EMAIL, undefined);
    assert.equal(require("../config/env").alertsEnabled, false);
    assert.equal(getAlerts().enabled, false);
    const off = createAlerts({ to: null, send: async () => { throw new Error("must not send"); } });
    assert.equal(await off.alert("UNHANDLED_ERROR", { status: 500 }), "off");
  });

  it("have the filterable subject, point to Render logs and carry no visitor data", async () => {
    const { alerts, sent } = harness();
    const result = await alerts.alert("UNHANDLED_ERROR", {
      errorName: "TypeError", code: "E_BROKEN", status: 500, requestId: "req-42",
      route: "/api/convert?email=visitor@example.com&file=holiday-photo.jpg#frag",
      // Fields outside the list are ignored, whatever they hold.
      email: "visitor@example.com", ip: "203.0.113.9", fileName: "holiday-photo.jpg", body: "secret", stack: "at /srv/app.js:1"
    });
    assert.equal(result, "sent");
    assert.equal(sent.length, 1);
    const [mail] = sent;
    assert.equal(mail.to, TO);
    assert.ok(mail.subject.startsWith(`${SUBJECT_PREFIX} `), mail.subject);
    assert.equal(mail.subject, "[QuickConvert alert] Unhandled server error (500)");
    assert.match(mail.html, /Full details are in Render → Logs\. Search for the request ID/);
    for (const expected of ["TypeError", "E_BROKEN", "/api/convert", "req-42", "abcdef1", "test-instance", "2026-12-15 10:00:00 UTC", "2026-12-15 15:30:00 IST"]) {
      assert.ok(mail.html.includes(expected), `contains ${expected}`);
    }
    for (const forbidden of ["visitor@example.com", "203.0.113.9", "holiday-photo", "?", "email=", "secret", "/srv/app.js", "frag"]) {
      assert.ok(!mail.html.includes(forbidden) && !mail.subject.includes(forbidden), `must not contain ${forbidden}`);
    }
  });

  it("send one email per type per 15 minutes and count the rest into the next one", async () => {
    const { alerts, sent, tick } = harness();
    assert.equal(await alerts.alert("UNHANDLED_ERROR", { requestId: "a" }), "sent");
    tick(1 * MIN);
    assert.equal(await alerts.alert("UNHANDLED_ERROR", { requestId: "b" }), "held");
    tick(1 * MIN);
    assert.equal(await alerts.alert("UNHANDLED_ERROR", { requestId: "c" }), "held");
    assert.equal(await alerts.alert("DATABASE_UNREACHABLE", {}), "sent", "another type is not held back");
    tick(PER_TYPE_MS);
    assert.equal(await alerts.alert("UNHANDLED_ERROR", { requestId: "d" }), "sent");
    assert.equal(sent.length, 3);
    assert.match(sent[2].html, /2 more of this type since 2026-12-15 10:01:00 UTC/);
  });

  it("stop at 10 emails a day so password-reset emails keep their quota, and start again the next day", async () => {
    const { alerts, sent, logs, tick } = harness();
    const results = [];
    for (let i = 0; i < DAILY_CAP + 2; i += 1) {
      results.push(await alerts.alert("UNHANDLED_ERROR", {}));
      tick(PER_TYPE_MS + 1);
    }
    assert.equal(DAILY_CAP, 10);
    assert.equal(results.filter(r => r === "sent").length, 10);
    assert.deepEqual(results.slice(10), ["capped", "capped"]);
    assert.ok(logs.some(([level, , msg]) => level === "warn" && msg === "Alert email not sent: daily limit reached"));
    tick(24 * 60 * MIN);
    assert.equal(await alerts.alert("UNHANDLED_ERROR", {}), "sent");
    assert.equal(sent.length, 11);
  });

  it("never throw when sending fails, and never log the address", async () => {
    const logs = [];
    const alerts = createAlerts({ to: TO, send: async () => { const e = new Error(`rejected for ${TO}`); e.code = "PROVIDER"; throw e; },
      logger: { warn: (o, m) => logs.push([o, m]), info: () => {} } });
    assert.equal(await alerts.alert("UNHANDLED_ERROR", {}), "failed");
    assert.equal(logs.length, 1);
    assert.equal(logs[0][1], "Alert email could not be sent");
    assert.ok(!JSON.stringify(logs).includes(TO), "the address is not logged");
  });

  it("wait at most the given time before an exit", async () => {
    const alerts = createAlerts({ to: TO, send: () => new Promise(() => {}) });
    const start = Date.now();
    assert.equal(await alerts.alertAndWait("UNCAUGHT_EXCEPTION", {}, 150), "timeout");
    assert.ok(Date.now() - start < 1500);
  });

  it("the test email says so", async () => {
    const { alerts, sent } = harness();
    assert.equal(await alerts.alert("TEST"), "sent");
    assert.equal(sent[0].subject, "[QuickConvert alert] Alerts are on");
    assert.match(sent[0].html, /This is a test\. .*Remove ALERT_TEST/);
  });

  it("index findings are named by collection and index only", () => {
    const names = indexFindingNames([
      { collection: "sessions", kind: "unexpected", name: "tokenHash_1", key: { tokenHash: 1 }, unique: true },
      { collection: "sessions", kind: "options", name: "expiresAt_1", key: { expiresAt: 1 }, expected: { expireAfterSeconds: 0 }, actual: {} }
    ]);
    assert.deepEqual(names, ["sessions.tokenHash_1", "sessions.expiresAt_1"]);
  });
});

describe("database watch", () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  it("reports once when the database stays unreachable past the delay", async () => {
    const connection = { readyState: 0 };
    const reports = [];
    const watch = createDbWatch({ connection, onDown: info => reports.push(info), delayMs: 60 });
    watch.down();
    watch.down();
    await wait(120);
    assert.equal(reports.length, 1);
    assert.ok(reports[0].downForMs >= 60);
    watch.down();
    await wait(120);
    assert.equal(reports.length, 1, "one report per outage");
    watch.up();
    watch.down();
    await wait(120);
    assert.equal(reports.length, 2, "a new outage after recovery is reported again");
    watch.up();
  });

  it("does not report a short blip that recovers within the delay", async () => {
    const connection = { readyState: 0 };
    const reports = [];
    const watch = createDbWatch({ connection, onDown: info => reports.push(info), delayMs: 80 });
    watch.down();
    await wait(20);
    connection.readyState = 1;
    watch.up();
    await wait(120);
    assert.equal(reports.length, 0);
  });
});

describe("error handler wiring", () => {
  let server;
  let base;
  const calls = [];

  before(async () => {
    const express = require("express");
    const { errorHandler } = require("../middleware/errorHandler");
    const { badRequest, unavailable } = require("../utils/httpError");
    const app = express();
    app.locals.alerts = { alert: async (type, fields) => { calls.push([type, fields]); return "sent"; } };
    app.get("/boom", () => { throw new TypeError("internal detail"); });
    app.get("/bad", () => { throw badRequest("Bad input.", "BAD_INPUT"); });
    app.get("/busy", () => { throw unavailable("Busy.", "SERVER_BUSY"); });
    app.use(errorHandler);
    server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise(resolve => server.close(resolve)));

  it("an unhandled error alerts once, with the route but no query string; the visitor's answer is unchanged", async () => {
    const res = await fetch(`${base}/boom?email=visitor@example.com`, { headers: { accept: "application/json" } });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.deepEqual(body.error, { code: "INTERNAL_SERVER_ERROR", message: "Something went wrong. Please try again." });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "UNHANDLED_ERROR");
    assert.equal(calls[0][1].errorName, "TypeError");
    assert.equal(calls[0][1].status, 500);
  });

  it("client errors and the busy answer do not alert", async () => {
    calls.length = 0;
    assert.equal((await fetch(`${base}/bad`)).status, 400);
    assert.equal((await fetch(`${base}/busy`)).status, 503);
    assert.equal(calls.length, 0);
  });

  it("createApp uses the alerts it is given", () => {
    const fake = { alert: async () => "sent" };
    assert.equal(require("../app").createApp({ alerts: fake }).locals.alerts, fake);
  });
});

describe("crash handler (child process)", () => {
  it("an uncaught exception sends the alert, then exits with code 1", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-alerts-crash-"));
    try {
      const out = path.join(dir, "mail.json");
      const script = `
        const fs = require("fs");
        const { createAlerts, installCrashHandlers } = require(${JSON.stringify(path.join(__dirname, "..", "utils", "alerts.js"))});
        const alerts = createAlerts({ to: "alerts@example.invalid", send: async m => fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(m)) });
        const quiet = { error() {}, fatal() {}, info() {}, warn() {} };
        installCrashHandlers({ logger: quiet, alerts });
        setTimeout(() => { const e = new RangeError("detail with visitor@example.com"); e.code = "E_CRASH"; throw e; }, 10);
      `;
      const run = spawnSync(process.execPath, ["-e", script], { cwd: dir, encoding: "utf8", timeout: 20000 });
      assert.equal(run.status, 1, run.stderr);
      const mail = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(mail.subject, "[QuickConvert alert] Server crashed (uncaught exception)");
      assert.match(mail.html, /RangeError/);
      assert.match(mail.html, /E_CRASH/);
      assert.ok(!mail.html.includes("visitor@example.com") && !mail.html.includes("detail with"), "no error message in the email");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pdf-lib parser warnings", () => {
  let base;
  let close;

  before(async () => { ({ base, close } = await helpers.startServer()); });
  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
  });

  it("a damaged PDF gives one structured report instead of plain-text lines", async () => {
    const pool = require("../services/jobPool").getPool();
    const reports = [];
    pool.onParserWarnings = info => reports.push(info);
    const written = [];
    const original = process.stderr.write;
    process.stderr.write = function (chunk, ...rest) { written.push(String(chunk)); return original.call(this, chunk, ...rest); };
    try {
      const damaged = Buffer.concat([Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog"), Buffer.alloc(2000, 0x41)]);
      const res = await helpers.upload(base, "/split", [{ name: "damaged.pdf", type: "application/pdf", data: damaged }], { mode: "extract", pages: "1" });
      assert.equal(res.status, 422);
      await new Promise(resolve => setTimeout(resolve, 300));
    } finally {
      process.stderr.write = original;
      pool.onParserWarnings = null;
    }
    assert.equal(reports.length, 1, JSON.stringify(reports));
    assert.equal(reports[0].tool, "splitPdf");
    assert.ok(reports[0].count >= 1);
    assert.ok(!written.some(line => /Trying to parse invalid object|Invalid object ref/.test(line)), written.join(""));
  });
});
