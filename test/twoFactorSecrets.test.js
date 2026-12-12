// Security-2: 2FA secrets are encrypted at rest (utils/secretBox.js), the key comes
// only from config/env.js (a fixed, public test-only key in test mode), nothing
// secret is ever logged, and plaintext secrets from before the release keep working
// and are encrypted on first use or by scripts/migrate-2fa-secrets.js.
const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { Writable } = require("stream");

const helpers = require("./helpers");
const speakeasy = require("speakeasy");
const pino = require("pino");
const mailer = require("../utils/mailer");
const sent = [];
mock.method(mailer, "sendMail", async message => { sent.push(message); });

const env = require("../config/env");
const secretBox = require("../utils/secretBox");
const { resolveTwoFactorKeys, decodeKey, TEST_ONLY_KEY } = require("../utils/secretKey");

const { json, client } = helpers;
const OTHER_KEY = crypto.randomBytes(32).toString("base64");
const codeAt = (secret, offsetSteps = 0) => speakeasy.totp({ secret, encoding: "base32", time: Math.floor(Date.now() / 1000) + offsetSteps * 30 });

// Everything the app logs while this file runs: the request logger and console.
const logged = [];
const logSink = new Writable({ write(chunk, _encoding, done) { logged.push(chunk.toString()); done(); } });
for (const level of ["log", "info", "warn", "error", "debug"]) {
  mock.method(console, level, (...args) => { logged.push(args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); });
}

let fakeDb;
let base;
let server;
const sensitive = new Set(); // secrets, stored values and keys that must never be logged

before(async () => {
  fakeDb = helpers.installFakeDb();
  env.ENABLE_REQUEST_LOGS = true; // test-only: turn the request logger on to capture it
  const { createApp } = require("../app");
  const app = createApp({ logger: pino({ level: "trace" }, logSink) });
  server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  env.corsOrigins.push(base);
  for (const key of [env.twoFactorKeys.current, OTHER_KEY]) {
    const bytes = decodeKey(key);
    for (const form of [bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")]) sensitive.add(form);
  }
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  fakeDb.restore();
  await require("../services/jobPool").getPool().close();
});

const stored = email => fakeDb.users().find(u => u.email === email).twoFactorSecret;

async function signUp(email) {
  const browser = client();
  const res = await json(base, "POST", "/api/register", { email, password: "correct horse 1" }, browser);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  fakeDb.updateUser(email, { emailVerified: true });
  return browser;
}

// A password sign-in that stops at the 2FA step; returns the browser holding the 2FA cookie.
async function passwordStep(email) {
  const browser = client();
  const res = await json(base, "POST", "/api/login", { email, password: "correct horse 1" }, browser);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.requires2FA, true);
  return browser;
}

describe("secretBox (encryption at rest)", () => {
  it("seals with a random IV, never stores the plaintext, and opens to the original", () => {
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    const a = secretBox.seal(secret);
    const b = secretBox.seal(secret);
    assert.match(a, /^v1:[0-9a-f]{8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]+$/);
    assert.notEqual(a, b, "a fresh IV every time");
    assert.ok(!a.includes(secret) && !Buffer.from(a).toString("base64").includes(secret));
    assert.equal(secretBox.open(a), secret);
    assert.equal(secretBox.open(b), secret);
    assert.equal(secretBox.open(secret), secret, "a plaintext value from before Security-2 still reads");
  });

  it("refuses tampered data, tag or IV, a truncated tag, a malformed value and an unknown key", () => {
    const sealed = secretBox.seal("JBSWY3DPEHPK3PXP");
    const [v, id, iv, tag, data] = sealed.split(":");
    const flip = s => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const cases = {
      data: [v, id, iv, tag, flip(data)],
      tag: [v, id, iv, flip(tag), data],
      iv: [v, id, flip(iv), tag, data],
      truncatedTag: [v, id, iv, tag.slice(0, 11), data],
      malformed: [v, id, iv, tag],
      unknownKey: [v, "00000000", iv, tag, data]
    };
    for (const [name, parts] of Object.entries(cases)) {
      assert.throws(() => secretBox.open(parts.join(":")), err => {
        assert.equal(err.code, "TWOFA_DECRYPT_FAILED", name);
        assert.ok(!err.message.includes(data) && !err.message.includes(tag), `${name}: no stored data in the message`);
        return true;
      }, name);
    }
  });

  it("reads values sealed with TWOFA_ENCRYPTION_KEY_OLD after the key changes; new values use the new key", () => {
    const original = env.twoFactorKeys;
    const sealedWithOld = secretBox.seal("JBSWY3DPEHPK3PXP");
    try {
      env.twoFactorKeys = { current: OTHER_KEY, old: original.current };
      assert.equal(secretBox.open(sealedWithOld), "JBSWY3DPEHPK3PXP");
      const fresh = secretBox.seal("JBSWY3DPEHPK3PXP");
      assert.notEqual(fresh.split(":")[1], sealedWithOld.split(":")[1], "new key id");
      env.twoFactorKeys = { current: OTHER_KEY };
      assert.throws(() => secretBox.open(sealedWithOld), { code: "TWOFA_DECRYPT_FAILED" }, "old key removed");
    } finally {
      env.twoFactorKeys = original;
    }
  });
});

describe("the key comes only from config/env.js", () => {
  const good = crypto.randomBytes(32);
  it("production and development refuse to start without a valid key; the message names the setting, never a value", () => {
    for (const NODE_ENV of ["production", "development"]) {
      assert.throws(() => resolveTwoFactorKeys({ NODE_ENV }), /TWOFA_ENCRYPTION_KEY is required/, NODE_ENV);
      const short = crypto.randomBytes(16).toString("base64");
      assert.throws(() => resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY: short }), err => !err.message.includes(short) && /32 bytes/.test(err.message));
      assert.throws(() => resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY: "not a key!" }), /32 bytes/);
      assert.throws(() => resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY: TEST_ONLY_KEY }), /test-only key/);
      assert.throws(() => resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY: good.toString("base64"), TWOFA_ENCRYPTION_KEY_OLD: good.toString("base64url") }), /must differ/);
      assert.equal(resolveTwoFactorKeys({ NODE_ENV, TWOFA_ENCRYPTION_KEY: good.toString("base64url") }).current, good.toString("base64url"));
    }
  });

  it("test mode without a key uses the fixed, public test-only key", () => {
    assert.equal(resolveTwoFactorKeys({ NODE_ENV: "test" }).current, TEST_ONLY_KEY);
    assert.equal(env.twoFactorKeys.current, TEST_ONLY_KEY, "this test process uses it");
    assert.equal(process.env.TWOFA_ENCRYPTION_KEY, undefined, "no real key in the test environment");
  });
});

describe("2FA with encrypted secrets, end to end", () => {
  it("setup stores the secret encrypted; turning on, signing in and the API never expose it", async () => {
    const email = "sealed@example.com";
    const browser = await signUp(email);
    const setup = await json(base, "GET", "/api/auth/2fa/generate", null, browser);
    assert.equal(setup.status, 200);
    const { secret } = setup.data;
    const value = stored(email);
    sensitive.add(secret).add(value);
    assert.ok(secretBox.isSealed(value) && !value.includes(secret), "stored encrypted");
    assert.equal(secretBox.open(value), secret);

    const on = await json(base, "POST", "/api/auth/2fa/verify", { token: codeAt(secret, -1) }, browser);
    assert.equal(on.status, 200, JSON.stringify(on.data));
    assert.equal(stored(email), value, "unchanged when turned on");

    const second = await passwordStep(email);
    const signIn = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret) }, second);
    assert.equal(signIn.status, 200, JSON.stringify(signIn.data));
    assert.equal(signIn.data.signedIn, true);
    const me = await json(base, "GET", "/api/auth/me", null, second);
    assert.equal(me.data.twoFactorSecret, undefined);
    assert.ok(!JSON.stringify(me.data).includes(value));
  });

  it("a plaintext secret from before Security-2 still works and is encrypted on first use", async () => {
    const email = "legacy-plain@example.com";
    await signUp(email);
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    sensitive.add(secret);
    fakeDb.updateUser(email, { twoFactorEnabled: true, twoFactorSecret: secret });
    const signIn = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret) }, await passwordStep(email));
    assert.equal(signIn.status, 200, JSON.stringify(signIn.data));
    const now = stored(email);
    sensitive.add(now);
    assert.ok(secretBox.isSealed(now), "encrypted after the first successful code");
    assert.equal(secretBox.open(now), secret);
    // And it keeps working encrypted.
    const again = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret, 1) }, await passwordStep(email));
    assert.equal(again.status, 200, JSON.stringify(again.data));
  });

  it("a wrong key or tampered data fails safely: 503, no sign-in, no attempt used up", async () => {
    const email = "fails-safely@example.com";
    await signUp(email);
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    const value = secretBox.seal(secret);
    sensitive.add(secret).add(value);
    fakeDb.updateUser(email, { twoFactorEnabled: true, twoFactorSecret: value, twoFactorFailures: 0 });

    const original = env.twoFactorKeys;
    let wrongKey;
    try {
      env.twoFactorKeys = { current: OTHER_KEY }; // the server is configured with another key
      wrongKey = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret) }, await passwordStep(email));
    } finally {
      env.twoFactorKeys = original;
    }
    assert.equal(wrongKey.status, 503);
    assert.equal(wrongKey.data.error.code, "TWOFA_UNAVAILABLE");

    const [v, id, iv, tag, data] = value.split(":");
    const tampered = [v, id, iv, tag, (data[0] === "A" ? "B" : "A") + data.slice(1)].join(":");
    sensitive.add(tampered);
    fakeDb.updateUser(email, { twoFactorSecret: tampered });
    const broken = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret) }, await passwordStep(email));
    assert.equal(broken.status, 503);
    assert.equal(broken.data.error.code, "TWOFA_UNAVAILABLE");
    for (const res of [wrongKey, broken]) {
      assert.ok(!res.cookies.some(c => c.name === "qc_sid"), "not signed in");
      assert.ok(!JSON.stringify(res.data).includes(secret) && !JSON.stringify(res.data).includes(data));
    }
    assert.equal(fakeDb.users().find(u => u.email === email).twoFactorFailures, 0, "a server fault is not a failed guess");

    // With the right key and intact data the same account signs in.
    fakeDb.updateUser(email, { twoFactorSecret: value });
    const ok = await json(base, "POST", "/api/auth/2fa/login", { token: codeAt(secret) }, await passwordStep(email));
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });

  it("nothing logged during setup, verification, a wrong key or tampered data contains a secret, a stored value or a key", () => {
    const text = logged.join("\n");
    assert.ok(logged.length >= 10, `the request logger was captured (${logged.length} entries)`);
    assert.match(text, /2fa\/login/, "the 2FA requests were logged");
    assert.match(text, /TWOFA_UNAVAILABLE|temporarily unavailable/, "the failures were logged");
    assert.ok(sensitive.size >= 10);
    for (const value of sensitive) {
      assert.ok(!text.includes(value), `a sensitive value (${value.length} characters) appears in the log`);
    }
  });
});

describe("scripts/migrate-2fa-secrets.js (in-memory database only)", () => {
  const { migrateTwoFactorSecrets, main } = require("../scripts/migrate-2fa-secrets");

  it("--dry-run only counts plaintext secrets; the real run encrypts them; a second run finds none", async () => {
    const plainA = speakeasy.generateSecret({ length: 20 }).base32;
    const plainB = speakeasy.generateSecret({ length: 20 }).base32;
    for (const [email, fields] of [
      ["mig-plain-a@example.com", { twoFactorEnabled: true, twoFactorSecret: plainA }],
      ["mig-plain-b@example.com", { twoFactorEnabled: false, twoFactorSecret: plainB }], // setup started, not finished
      ["mig-sealed@example.com", { twoFactorEnabled: true, twoFactorSecret: secretBox.seal(plainA) }],
      ["mig-none@example.com", { twoFactorEnabled: false, twoFactorSecret: "" }]
    ]) {
      await signUp(email);
      fakeDb.updateUser(email, fields);
    }
    const before = fakeDb.users().map(u => [u.email, u.twoFactorSecret]);
    const plaintextBefore = fakeDb.users().filter(u => u.twoFactorSecret && !secretBox.isSealed(u.twoFactorSecret)).length;

    const dry = await migrateTwoFactorSecrets({ dryRun: true });
    assert.equal(dry.plaintext, plaintextBefore);
    assert.equal(dry.encrypted, 0);
    assert.deepEqual(fakeDb.users().map(u => [u.email, u.twoFactorSecret]), before, "dry run changed nothing");

    const run = await migrateTwoFactorSecrets({ dryRun: false });
    assert.equal(run.encrypted, plaintextBefore);
    assert.equal(run.changedMeanwhile, 0);
    assert.equal(secretBox.open(stored("mig-plain-a@example.com")), plainA);
    assert.equal(secretBox.open(stored("mig-plain-b@example.com")), plainB);
    assert.equal(stored("mig-none@example.com"), "");
    assert.ok(fakeDb.users().every(u => !u.twoFactorSecret || secretBox.isSealed(u.twoFactorSecret)));

    const again = await migrateTwoFactorSecrets({ dryRun: true });
    assert.equal(again.plaintext, 0);
  });

  it("refuses unknown arguments before connecting to any database", async () => {
    const mongoose = require("mongoose");
    const connect = mock.method(mongoose, "connect", async () => { throw new Error("must not connect"); });
    try {
      assert.equal(await main(["--yes"]), 2);
      assert.equal(connect.mock.callCount(), 0, "never tried to connect");
    } finally {
      connect.mock.restore();
    }
  });
});
