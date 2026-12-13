// Stage 7.0: the real-MongoDB suite's safety gate (test/mongoGate.js), tested
// without any database. mongo.test.js drops the database it is given, so the gate
// must refuse anything that is not a local test database, and must decide that
// from process.env alone: no process here may open the project's .env.
require("./isolatedUploads"); // every test file runs with an isolated uploads folder (uploadsDir.test.js)
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { refusal, databaseName, hosts } = require("./mongoGate");

const LOCAL = "mongodb://127.0.0.1:27017/quickconvert_test";

describe("mongo.test.js safety gate", () => {
  it("accepts a local test database on 127.0.0.1 or localhost", () => {
    assert.equal(refusal(LOCAL), null);
    assert.equal(refusal("mongodb://localhost:27017/qc_test_db"), null);
    assert.equal(refusal("mongodb://localhost/quickconvert_test", "mongodb://127.0.0.1:1/quickconvert-test-never-connects"), null);
  });

  it("refuses when no address is given", () => {
    assert.match(refusal(""), /set QC_TEST_MONGO_URI/);
    assert.match(refusal(undefined), /set QC_TEST_MONGO_URI/);
  });

  it("refuses a database name without \"test\"", () => {
    assert.match(refusal("mongodb://127.0.0.1:27017/quickconvert"), /must contain "test"/);
    assert.match(refusal("mongodb://127.0.0.1:27017/production"), /must contain "test"/);
  });

  it("refuses any host that is not 127.0.0.1 or localhost, and every SRV address", () => {
    for (const uri of [
      "mongodb://db.example.com:27017/quickconvert_test",
      "mongodb://remote.invalid:27017/quickconvert_test",
      "mongodb://127.0.0.1:27017,db.example.com:27017/quickconvert_test",
      "mongodb://10.0.0.5:27017/quickconvert_test",
      "mongodb://127.0.0.1.example.com/quickconvert_test",
      "not a uri"
    ]) assert.match(refusal(uri), /local mongod/, uri.replace(/\/\/[^@/]*@/, "//<creds>@"));
    assert.match(refusal("mongodb+srv://cluster.invalid/quickconvert_test"), /SRV/);
    assert.match(refusal("mongodb+srv://localhost/quickconvert_test"), /SRV/);
  });

  it("refuses an address equal to MONGO_URI from the environment, or MONGO_URI's own database", () => {
    assert.match(refusal(LOCAL, LOCAL), /same address as MONGO_URI/);
    assert.match(refusal(LOCAL, ` ${LOCAL} `), /same address as MONGO_URI/);
    assert.match(refusal(LOCAL, "mongodb://localhost:27017/quickconvert_test?retryWrites=true"), /database MONGO_URI uses/);
    assert.equal(refusal(LOCAL, "mongodb+srv://cluster.invalid/quickconvert"), null, "a remote production cluster is not this local test database");
  });

  it("parses names and hosts without printing anything", () => {
    assert.equal(databaseName(LOCAL), "quickconvert_test");
    assert.deepEqual(hosts("mongodb://reader@A.example.com:27017,b.example.com/x"), ["a.example.com", "b.example.com"]);
    assert.deepEqual(hosts("nonsense"), []);
  });

  it("loading mongo.test.js never opens the project's .env (envReadProbe), whatever the gate decides", () => {
    const projectRoot = path.join(__dirname, "..");
    const probe = path.join(__dirname, "envReadProbe.js");
    const cases = [
      ["no QC_TEST_MONGO_URI", {}, /set QC_TEST_MONGO_URI/],
      ["non-test name", { QC_TEST_MONGO_URI: "mongodb://127.0.0.1:27017/quickconvert" }, /must contain/],
      // Passes every rule up to the last one, the MONGO_URI comparison (where the old gate read .env).
      ["equal to MONGO_URI", { QC_TEST_MONGO_URI: LOCAL, MONGO_URI: LOCAL }, /same address as MONGO_URI/]
    ];
    for (const [label, vars, expected] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-test-mongogate-"));
      const probeLog = path.join(dir, "env-probe.log");
      try {
        const keep = ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "QC_GUARD_LOG"];
        const env = Object.fromEntries(keep.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
        // Keep the safety guard (NODE_OPTIONS from the hardened runner) and add the probe.
        env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --require "${probe.replace(/\\/g, "/")}"`.trim();
        Object.assign(env, { NODE_ENV: "test", QC_ENV_PROBE_ROOT: projectRoot, QC_ENV_PROBE_LOG: probeLog, ...vars });
        const result = spawnSync(process.execPath, ["--test-reporter=tap", path.join(__dirname, "mongo.test.js")], {
          cwd: dir, env, encoding: "utf8", timeout: 60_000, windowsHide: true
        });
        assert.equal(result.status, 0, `${label}: exit ${result.status}\n${result.stderr}`);
        assert.match(result.stdout, /# SKIP/, `${label}: the suite was not skipped`);
        assert.match(result.stdout, expected, `${label}: wrong skip reason`);
        assert.doesNotMatch(result.stdout + result.stderr, /127\.0\.0\.1:27017/, `${label}: an address was printed`);
        const opens = fs.existsSync(probeLog) ? fs.readFileSync(probeLog, "utf8").split(/\r?\n/).filter(Boolean) : [];
        assert.deepEqual(opens, [], `${label}: tried to open the project's .env`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
