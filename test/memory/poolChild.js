// Isolated child for JobPool watchdog / heap-limit tests. Prints "@@RESULT {json}".
//   node test/memory/poolChild.js <scenario>
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never";
process.env.JWT_SECRET = "test-secret-".padEnd(48, "x");
require("../isolatedUploads"); // inherited from memory.test.js, or its own when run alone

const path = require("path");
const { JobPool } = require("../../services/jobPool");

const MB = 1024 * 1024;
const WORKER = path.join(__dirname, "..", "workers", "misbehave.js");
const quiet = { warn() {}, error() {}, info() {} };

async function main(scenario) {
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
  const out = { scenario, baselineMb: Math.round(baseline / MB) };

  if (scenario === "external") {
    const limitMb = Math.round(baseline / MB) + 300;
    const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 60_000, memoryLimitMb: limitMb, workerFile: WORKER, logger: quiet });
    const started = Date.now();
    try {
      await pool.run("growExternal", { stepMb: 32, maxMb: 1400 });
      out.outcome = "completed";
    } catch (err) {
      out.outcome = err.code || err.message;
      out.status = err.status;
    }
    out.durationMs = Date.now() - started;
    out.limitMb = limitMb;
    out.memoryKills = pool.stats().memoryKills;
    // The pool must keep working after a kill.
    out.afterKill = (await pool.run("echo", { n: 1 })).echo?.n === 1 ? "ok" : "broken";
    await pool.close();
  } else if (scenario === "two-jobs") {
    // One hog and one innocent job in parallel: only the hog may be killed.
    const limitMb = Math.round(baseline / MB) + 300;
    const pool = new JobPool({ size: 2, queueLimit: 5, timeoutMs: 60_000, memoryLimitMb: limitMb, workerFile: WORKER, logger: quiet });
    const hog = pool.run("growExternal", { stepMb: 32, maxMb: 1400 }).then(() => "completed", err => err.code);
    const innocent = pool.run("growExternal", { stepMb: 8, maxMb: 40, delayMs: 40 }).then(() => "completed", err => err.code);
    out.hog = await hog;
    out.innocent = await innocent;
    await pool.close();
  } else if (scenario === "heap") {
    const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 60_000, heapMb: 96, workerFile: WORKER, logger: quiet });
    try {
      await pool.run("growHeap", {});
      out.outcome = "completed";
    } catch (err) {
      out.outcome = err.code || err.message;
      out.status = err.status;
    }
    out.afterKill = (await pool.run("echo", { n: 2 })).echo?.n === 2 ? "ok" : "broken";
    await pool.close();
  } else if (scenario === "hung-child") {
    // A worker's native child (think: a hung Ghostscript) must die with the job.
    const fs = require("fs");
    const os = require("os");
    const records = require("../../utils/engineRecords");
    const { uploadRoot } = require("../../middleware/upload");
    const recordsDir = path.join(uploadRoot, ".engines");
    const validPid = value => Number.isSafeInteger(value) && value > 0; // never 0 (= this process group) or negative
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const pidDir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-pid-"));
    const pidFile = path.join(pidDir, "pid"); // written by the stand-in itself; only for cleanup below
    try {
      // The engine's pid comes from its record: utils/engines.js marks it "running"
      // with the pid right after spawn() returns, before the engine has even loaded,
      // so the test does not depend on the stand-in's own (slower) startup.
      let engine = null;
      const seen = new Set();
      const look = () => {
        for (const { record } of records.list(recordsDir).records) {
          if (record) seen.add(record.state);
          if (!engine && record?.state === "running" && validPid(record.pid)) engine = { pid: record.pid };
        }
      };
      const watcher = setInterval(look, 20);
      const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 2000, workerFile: WORKER, logger: quiet });
      const started = Date.now();
      try {
        await pool.run("spawnForever", { pidFile });
        out.outcome = "completed";
      } catch (err) {
        out.outcome = err.code;
      } finally {
        clearInterval(watcher);
        look();
      }
      out.durationMs = Date.now() - started;
      out.engineStarted = Boolean(engine);
      out.recordStatesSeen = [...seen];
      if (engine) {
        out.enginePid = engine.pid;
        const alive = () => { try { process.kill(engine.pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
        for (let i = 0; i < 50 && alive(); i += 1) await sleep(100);
        out.childAlive = alive();
        if (out.childAlive) process.kill(engine.pid);
      } else {
        // The job timed out before the engine was recorded as running. If the worker
        // was stopped between spawn() and that record, the stand-in may still run
        // untracked: end it by the pid it wrote itself (validated), so the test
        // leaves no process behind. This is cleanup only; the test fails either way.
        await sleep(3000);
        let orphan = null;
        try { orphan = Number(fs.readFileSync(pidFile, "utf8")); } catch { /* never wrote it */ }
        out.orphanPid = validPid(orphan) ? orphan : null;
        if (out.orphanPid) try { process.kill(out.orphanPid); } catch { /* gone */ }
      }
      out.afterTimeout = (await pool.run("echo", { n: 3 })).echo?.n === 3 ? "ok" : "broken";
      await pool.close();
      // The engine's record stays in this process's folder (on Windows it is never
      // removed automatically). Do the manual cleanup the log asks for, but only for
      // records whose process is proven gone; then the exit hook can remove the folder.
      for (const { file, record } of records.list(recordsDir).records) {
        const gone = validPid(record?.pid) && (() => { try { process.kill(record.pid, 0); return false; } catch (e) { return e.code === "ESRCH"; } })();
        if (gone) fs.unlinkSync(file);
      }
      out.engineRecordsLeft = fs.existsSync(recordsDir) ? fs.readdirSync(recordsDir).length : 0;
    } finally {
      try {
        fs.rmSync(pidDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (err) {
        out.pidDirError = err.code;
      }
      out.pidDirRemoved = !fs.existsSync(pidDir);
    }
  } else if (scenario === "broken-worker") {
    // A worker that cannot even load must not crash-loop the server: requests get
    // a clean 503 once the pool gives up, instead of hanging or a process crash.
    const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 5000, workerFile: path.join(__dirname, "..", "workers", "broken.js"), logger: quiet });
    const outcomes = [];
    const started = Date.now();
    for (let i = 0; i < 6; i += 1) {
      try {
        await pool.run("echo", {});
        outcomes.push("completed");
      } catch (err) {
        outcomes.push(`${err.status} ${err.code}`);
      }
    }
    out.outcomes = outcomes;
    out.healthy = pool.stats().healthy;
    out.durationMs = Date.now() - started;
    await pool.close();
  }

  clearInterval(sampler);
  out.peakMb = Math.round(peak / MB);
  process.stdout.write(`@@RESULT ${JSON.stringify(out)}\n`);
}

main(process.argv[2]).then(() => process.exit(0), err => {
  process.stdout.write(`@@RESULT ${JSON.stringify({ crashed: String(err?.stack || err) })}\n`);
  process.exit(1);
});
