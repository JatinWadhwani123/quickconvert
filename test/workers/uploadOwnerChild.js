// Test helper process for test/uploadsCleanup.test.js: a second QuickConvert
// process with its own upload folder.
//   node uploadOwnerChild.js folder [withFile]  -> creates its folder (optionally with a file)
//   node uploadOwnerChild.js server              -> also runs a test server whose tool
//                                                   jobs use the lifecycle stub worker
//   node uploadOwnerChild.js realserver          -> a test server with the real job pool
//                                                   (set GHOSTSCRIPT_PATH for a stand-in engine)
//   node uploadOwnerChild.js engine <file> <argsJson> -> starts a native engine through the
//                                                   real utils/engines.js run(), recording it
//                                                   in this process's folder, for a job folder
//   node uploadOwnerChild.js folder emptyEngines|engineRecord -> an engine-records folder,
//                                                   empty or with a (pending) record
//   node uploadOwnerChild.js folder engineTemp[AndRecord|Other|PoolLive|PoolClosed]
//        -> an engine-records folder holding a half-written temporary record file (as
//           writeAtomic leaves when its thread is stopped mid-write), plus: a pending
//           record | an unrelated *.tmp | the real job pool with its worker alive at
//           exit | the real job pool already closed (its worker exited)
// It reports { pid, folder, base? } over IPC and then answers messages:
//   { exit: true }   -> graceful exit (process "exit" hook runs)
//   { list: true }   -> waits for its requests' cleanup, replies with its folder's contents
const fs = require("fs");
const path = require("path");

const helpers = require("../helpers"); // sets the test environment first
const { uploadRoot, ownerIdentityReady } = require("../../middleware/upload");

(async () => {
  const [mode, withFile] = process.argv.slice(2);
  await ownerIdentityReady; // Windows: as server.js does before it serves anything
  const info = { pid: process.pid, folder: uploadRoot };
  if (withFile === "withFile") fs.writeFileSync(path.join(uploadRoot, "held-by-child.bin"), Buffer.alloc(1024, 7));
  if (withFile === "emptyEngines") fs.mkdirSync(path.join(uploadRoot, ".engines"));
  if (withFile === "engineRecord") {
    require("../../utils/engineRecords").writePending(path.join(uploadRoot, ".engines"), { engine: "fake", workDir: null });
  }
  if (withFile && withFile.startsWith("engineTemp")) {
    const crypto = require("crypto");
    const dir = path.join(uploadRoot, ".engines");
    fs.mkdirSync(dir);
    info.tempName = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}.json.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(path.join(dir, info.tempName), "{\"version\":1,\"sta"); // cut off mid-write
    if (withFile === "engineTempAndRecord") {
      info.recordFile = path.basename(require("../../utils/engineRecords").writePending(dir, { engine: "fake", workDir: null }).file);
    }
    if (withFile === "engineTempOther") fs.writeFileSync(path.join(dir, "notes.tmp"), "x");
    if (withFile === "engineTempPoolLive" || withFile === "engineTempPoolClosed") {
      const { JobPool } = require("../../services/jobPool");
      const pool = new JobPool({ size: 1, queueLimit: 1, timeoutMs: 30_000, workerFile: path.join(__dirname, "misbehave.js"), logger: { warn() {}, error() {}, info() {} } });
      await pool.run("echo", {}); // its worker thread is up (a record writer)
      if (withFile === "engineTempPoolClosed") await pool.close();
      info.recordWriters = require("../../utils/uploadOwner").activeRecordWriters();
    }
  }
  if (mode === "engine") {
    const jobDir = fs.mkdtempSync(path.join(uploadRoot, "job-"));
    const [file, argsJson] = process.argv.slice(3);
    const args = JSON.parse(argsJson).map(arg => arg.replace("{jobDir}", jobDir));
    info.jobDir = jobDir;
    require("../../utils/engines").run(file, args, { recordsDir: path.join(uploadRoot, ".engines"), workDir: jobDir })
      .catch(() => {}); // the test kills this process while the engine runs
  }
  if (mode === "realserver") {
    const { base } = await helpers.startServer();
    info.base = base;
  }
  if (mode === "server") {
    const jobPool = require("../../services/jobPool");
    jobPool.setPool(new jobPool.JobPool({
      size: 1, queueLimit: 3, timeoutMs: 120_000,
      workerFile: path.join(__dirname, "lifecycle.js"),
      logger: { warn() {}, error() {}, info() {} }
    }));
    const { base } = await helpers.startServer();
    info.base = base;
  }
  process.on("message", async message => {
    if (message.exit) process.exit(0);
    if (message.list) {
      await require("../../services/fileToolsService").settled();
      process.send({ id: message.id, entries: helpers.uploadsNow() });
    }
  });
  process.send({ ready: true, ...info });
})().catch(err => {
  console.error(err);
  process.exit(1);
});
