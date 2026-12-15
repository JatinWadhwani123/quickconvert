// Stage 5.2c: the startup index check (utils/indexCheck.js) and a reproduction of the
// 2026-12-14 sign-in outage. Production's sessions collection had a legacy UNIQUE index
// on tokenHash; session rows have no tokenHash, so MongoDB saw every new row as
// tokenHash: null and only one session could exist. Here the same index is added to the
// in-memory test database (helpers.installFakeDb().addIndex), which enforces it the way
// MongoDB does. test/mongo.test.js repeats the reproduction against a real MongoDB.
require("./isolatedUploads");
const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const helpers = require("./helpers");
const { json, client } = helpers;
const { runIndexCheck, compareIndexes, declaredIndexes, actualIndexes, resetIndexCheck, indexStatus } = require("../utils/indexCheck");
const Session = require("../models/session");
const User = require("../models/user");
const Team = require("../models/team");

// A logger that records what would be written (level, fields, message).
function recorder() {
  const lines = [];
  const at = level => (fields, message) => lines.push({ level, fields, message });
  return { lines, logger: { info: at("info"), warn: at("warn"), error: at("error") } };
}

const SESSION_DECLARED = [
  { key: { user: 1 }, name: "user_1", options: { unique: false, sparse: false, expireAfterSeconds: null, partialFilterExpression: null } },
  { key: { expiresAt: 1 }, name: "expiresAt_1", options: { unique: false, sparse: false, expireAfterSeconds: 0, partialFilterExpression: null } },
  { key: { user: 1, deviceId: 1 }, name: "user_1_deviceId_1", options: { unique: false, sparse: false, expireAfterSeconds: null, partialFilterExpression: null } }
];

describe("compareIndexes (pure)", () => {
  it("reads what the Session model declares", () => {
    assert.deepEqual(declaredIndexes(Session), SESSION_DECLARED);
  });

  it("matches the production sessions collection as it is now (after the fix)", () => {
    const live = actualIndexes([
      { v: 2, key: { _id: 1 }, name: "_id_" },
      { v: 2, key: { user: 1 }, name: "user_1", background: true },
      { v: 2, key: { expiresAt: 1 }, name: "expiresAt_1", expireAfterSeconds: 0 },
      { v: 2, key: { user: 1, deviceId: 1 }, name: "user_1_deviceId_1" }
    ]);
    assert.deepEqual(compareIndexes(declaredIndexes(Session), live), []);
  });

  it("flags the legacy unique tokenHash index and the expiresAt index without TTL (production on 2026-12-14)", () => {
    const live = actualIndexes([
      { v: 2, key: { _id: 1 }, name: "_id_" },
      { v: 2, key: { tokenHash: 1 }, name: "tokenHash_1", unique: true },
      { v: 2, key: { user: 1 }, name: "user_1" },
      { v: 2, key: { expiresAt: 1 }, name: "expiresAt_1" },
      { v: 2, key: { user: 1, deviceId: 1 }, name: "user_1_deviceId_1" }
    ]);
    assert.deepEqual(compareIndexes(declaredIndexes(Session), live), [
      { kind: "unexpected", name: "tokenHash_1", key: { tokenHash: 1 }, unique: true },
      { kind: "options", name: "expiresAt_1", key: { expiresAt: 1 }, expected: { expireAfterSeconds: 0 }, actual: { expireAfterSeconds: null } }
    ]);
  });

  it("reports a declared index that is missing, a non-unique extra, and unique or sparse differences", () => {
    const live = actualIndexes([
      { v: 2, key: { _id: 1 }, name: "_id_" },
      { v: 2, key: { email: 1 }, name: "email_1" },
      { v: 2, key: { name: 1 }, name: "name_1" }
    ]);
    assert.deepEqual(compareIndexes(declaredIndexes(User), live), [
      { kind: "options", name: "email_1", key: { email: 1 }, expected: { unique: true }, actual: { unique: false } },
      { kind: "unexpected", name: "name_1", key: { name: 1 }, unique: false },
      { kind: "missing", name: "googleId_1", key: { googleId: 1 } }
    ]);
  });

  it("treats key order as significant, like MongoDB", () => {
    const live = actualIndexes([{ v: 2, key: { deviceId: 1, user: 1 }, name: "deviceId_1_user_1" }]);
    const kinds = compareIndexes([SESSION_DECLARED[2]], live).map(finding => finding.kind);
    assert.deepEqual(kinds, ["unexpected", "missing"]);
  });
});

describe("startup index check and the 2026-12-14 sign-in outage", () => {
  let fakeDb, base, close;
  const password = "correct horse 1";

  before(async () => {
    fakeDb = helpers.installFakeDb();
    ({ base, close } = await helpers.startServer());
  });
  after(async () => {
    await close();
    fakeDb.restore();
    await require("../services/jobPool").getPool().close();
  });
  beforeEach(() => {
    fakeDb.reset();
    fakeDb.clearIndexes();
    resetIndexCheck();
  });

  const register = async email => json(base, "POST", "/api/register", { email, password }, client());
  const login = async email => json(base, "POST", "/api/login", { email, password }, client());

  it("reproduces the outage: with the legacy unique index, only the first session can exist", async () => {
    fakeDb.addIndex("Session", { tokenHash: 1 }, { unique: true });
    assert.equal((await register("first@example.com")).status, 201, "the first session is created");

    const second = await login("first@example.com");
    assert.equal(second.status, 500, "a second sign-in fails, as in production");
    assert.equal(second.data.error.code, "INTERNAL_SERVER_ERROR");

    const signup = await register("second@example.com");
    assert.equal(signup.status, 500, "registering fails at the session step");
    assert.equal(fakeDb.users().length, 2, "while the account itself was created (as reported)");
    assert.equal(fakeDb.sessions().length, 1);
  });

  it("the check finds it: one warning for sessions, cached status 'mismatch', reported by /health/ready", async () => {
    fakeDb.addIndex("Session", { tokenHash: 1 }, { unique: true });
    assert.equal((await register("someone@example.com")).status, 201);
    assert.equal(indexStatus(), "pending");
    assert.equal((await (await fetch(`${base}/health/ready`)).json()).indexes, "pending");

    const { lines, logger } = recorder();
    const result = await runIndexCheck({ logger, models: [User, Team, Session] });
    assert.equal(result.status, "mismatch");
    assert.deepEqual(result.findings, [{ collection: "sessions", kind: "unexpected", name: "tokenHash_1", key: { tokenHash: 1 }, unique: true }]);

    const warnings = lines.filter(line => line.level === "warn");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /unexpected UNIQUE index/);
    assert.deepEqual(warnings[0].fields, { collection: "sessions", kind: "unexpected", name: "tokenHash_1", key: { tokenHash: 1 }, unique: true });
    // Collection, index name and key pattern only: no document data in any log line.
    assert.doesNotMatch(JSON.stringify(lines), /someone@example\.com|"_id"|csrf/i);

    const health = await fetch(`${base}/health/ready`);
    assert.equal(health.status, 200, "an index mismatch is reported, not a reason to restart");
    assert.deepEqual(await health.json(), { ok: true, database: "up", processing: "up", indexes: "mismatch" });
  });

  it("/health/ready reads the cached result and never lists indexes per request", async () => {
    await runIndexCheck({ logger: recorder().logger, models: [User, Team, Session] });
    let listed = 0;
    const original = Session.collection.indexes;
    Session.collection.indexes = async (...args) => { listed += 1; return original.apply(Session.collection, args); };
    try {
      for (let i = 0; i < 3; i += 1) assert.equal((await (await fetch(`${base}/health/ready`)).json()).indexes, "ok");
      assert.equal(listed, 0);
    } finally {
      Session.collection.indexes = original;
    }
  });

  it("without the legacy index (after the fix): repeated sign-ins work and the check reports ok", async () => {
    assert.equal((await register("fixed@example.com")).status, 201);
    for (let i = 0; i < 3; i += 1) assert.equal((await login("fixed@example.com")).status, 200);
    assert.equal(fakeDb.sessions().length, 4);

    const { lines, logger } = recorder();
    const result = await runIndexCheck({ logger, models: [User, Team, Session] });
    assert.equal(result.status, "ok");
    assert.deepEqual(lines.map(line => [line.level, line.message]), [["info", "Database index check: indexes match the models"]]);
    assert.equal((await (await fetch(`${base}/health/ready`)).json()).indexes, "ok");
  });

  it("warns when an index has the expected key but no TTL (the legacy expiresAt_1)", async () => {
    fakeDb.addIndex("Session", { expiresAt: 1 });
    const { lines, logger } = recorder();
    const result = await runIndexCheck({ logger, models: [Session] });
    assert.equal(result.status, "mismatch");
    const warning = lines.find(line => line.level === "warn");
    assert.match(warning.message, /options differ/);
    assert.deepEqual(warning.fields, { collection: "sessions", kind: "options", name: "expiresAt_1", key: { expiresAt: 1 }, expected: { expireAfterSeconds: 0 }, actual: { expireAfterSeconds: null } });
  });

  it("logs a failed automatic index build by name and code only, and still compares", async () => {
    const original = Session.init;
    Session.init = async () => {
      throw Object.assign(new Error("Index with name: expiresAt_1 already exists with different options"), { code: 85, codeName: "IndexOptionsConflict" });
    };
    try {
      const { lines, logger } = recorder();
      const result = await runIndexCheck({ logger, models: [Session] });
      const failed = lines.find(line => line.level === "error");
      assert.equal(failed.message, "Database index check: automatic index creation failed");
      assert.deepEqual(failed.fields, { collection: "sessions", err: { name: "Error", code: 85, codeName: "IndexOptionsConflict" } });
      assert.equal(result.status, "ok", "the comparison itself still ran");
    } finally {
      Session.init = original;
    }
  });

  it("reports 'error' when the indexes cannot be read, without throwing", async () => {
    const original = Session.collection.indexes;
    Session.collection.indexes = async () => { throw Object.assign(new Error("not authorized"), { code: 13, codeName: "Unauthorized" }); };
    try {
      const { lines, logger } = recorder();
      const result = await runIndexCheck({ logger, models: [Session] });
      assert.equal(result.status, "error");
      assert.deepEqual(lines.at(-1), { level: "warn", fields: { err: { name: "Error", code: 13, codeName: "Unauthorized" } }, message: "Database index check could not run" });
      assert.equal((await (await fetch(`${base}/health/ready`)).json()).indexes, "error");
    } finally {
      Session.collection.indexes = original;
    }
  });
});
