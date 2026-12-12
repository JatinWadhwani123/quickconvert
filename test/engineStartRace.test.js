// P28-06 regression tests: a job worker stopped while its native engine runs.
//
// Originally utils/engines.js run() spawned the engine inside the worker thread and
// only then told the pool its pid (announce "start"). A worker stopped in between
// (timeout, abort, memory kill, shutdown, crash) left the engine running with no
// one tracking it, and children of a terminated worker's event loop are never
// reaped by it. The fix: the main thread creates, tracks and reaps every engine; a
// worker only asks for one and awaits the result.
//
// [genuine processes, simulated timing] The stand-in processes, the JobPool, its
// timeout, abort, memory watchdog, shutdown and kill logic are all real. Only the
// worker's misbehaviour is forced (test/workers/slowSpawn.js): it hangs with
// Atomics.wait (no CPU) or ends itself. If the worker creates the engine itself
// (the original design), it is held or crashed right after spawn() returns, which
// is P28-06's window. The stand-in is a small node script, never Ghostscript or
// LibreOffice. Engine records go to a temporary folder, never to uploads/.
//
// Verdicts use the stand-in's own liveness (by the pid spawn() returned, checked
// against the pid it wrote itself, plus its heartbeat), not logs or record states.
// On Linux, /proc tells a reaped process from a zombie; elsewhere that check is
// reported as not performed.
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never";
process.env.JWT_SECRET = "test-secret-".padEnd(48, "x");

// Installed before anything loads utils/engines.js, so every process the MAIN
// thread creates or kills is seen (a worker thread has its own module instances).
const childProcess = require("child_process");
const mainSpawns = []; // stand-in processes created by this (main) thread
const kills = []; // kills issued by this thread: { pid, how, at }
const realSpawn = childProcess.spawn;
childProcess.spawn = function spySpawn(file, args, options) {
  const child = realSpawn.call(this, file, args, options);
  if (file === process.execPath && args?.[0] === "-e") mainSpawns.push({ pid: child.pid, pidFile: args[2], at: Date.now() });
  if (file === "taskkill") kills.push({ pid: Number(args[1]), how: "taskkill", at: Date.now() });
  return child;
};
const realSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = function spySpawnSync(file, args, options) {
  if (file === "taskkill") kills.push({ pid: Number(args[1]), how: "taskkill-sync", at: Date.now() });
  return realSpawnSync.call(this, file, args, options);
};
const realKill = process.kill;
process.kill = function spyKill(pid, signal) {
  if (signal === "SIGKILL") kills.push({ pid, how: "SIGKILL", at: Date.now() });
  return realKill.call(this, pid, signal);
};

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

require("./isolatedUploads"); // never the real uploads/, even if a pool falls back to it
const { JobPool } = require("../services/jobPool");
const records = require("../utils/engineRecords");

const WORKER = path.join(__dirname, "workers", "slowSpawn.js");
const TIMEOUT_MS = 1500; // the timeout scenario's own pool timeout
const HOLD_MS = 6000; // original design: how long the worker is held right after spawn()
const GRACE_MS = 2000; // after the worker has exited: time for any kill to take effect
const STAND_IN_LIFE_MS = 60_000; // a stand-in always exits by itself after this

const quiet = { warn() {}, error() {}, info() {} };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const validPid = value => Number.isSafeInteger(value) && value > 0;
const isLinux = process.platform === "linux";
const pidAlive = pid => {
  try {
    realKill.call(process, pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};
const readText = file => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
// Linux only: the process state letter from /proc ("Z" = zombie), or "absent"
// once the process has been reaped. Not available elsewhere.
const procState = pid => {
  if (!isLinux) return null;
  const stat = readText(`/proc/${pid}/stat`);
  return stat ? stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] : "absent";
};
async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

function tempFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-p2806-"));
  return {
    dir,
    recordsDir: path.join(dir, "records"),
    markerFile: path.join(dir, "worker-spawned.json"),
    pidFile: path.join(dir, "standin.pid"),
    beatFile: path.join(dir, "standin.beat")
  };
}

// The stand-in's pid as spawn() returned it, and which thread created it.
function engineOf(files) {
  const marker = JSON.parse(readText(files.markerFile) || "null");
  if (validPid(marker?.pid)) return { pid: marker.pid, createdBy: "worker thread", at: marker.at };
  const main = mainSpawns.find(s => s.pidFile === files.pidFile);
  if (validPid(main?.pid)) return { pid: main.pid, createdBy: "main thread", at: main.at };
  return null;
}

// Cleanup only: ends every stand-in this test created (by the pid spawn() returned
// moments ago, or the one it wrote itself), then removes the temporary folder.
async function cleanup(files, pool, t) {
  const pids = new Set([engineOf(files)?.pid, Number(readText(files.pidFile))].filter(validPid));
  for (const pid of pids) {
    if (pidAlive(pid)) try { realKill.call(process, pid); } catch { /* gone */ }
  }
  for (const pid of pids) await waitFor(() => !pidAlive(pid), 5000);
  await pool.close();
  try {
    fs.rmSync(files.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch { /* reported below */ }
  t.diagnostic(JSON.stringify({ cleanup: { standInsGone: [...pids].every(pid => !pidAlive(pid)), tempDirRemoved: !fs.existsSync(files.dir) } }));
}

// One stop scenario: the worker's engine runs, the worker is stopped by `trigger`
// (or by the pool's own timeout), and the engine must end up killed and reaped.
async function stopScenario(t, { name, poolOptions = {}, payload, trigger = null, expectCode }) {
  const files = tempFiles();
  let over = false; // for the memory scenario's injected probe
  const pool = new JobPool({
    size: 1, queueLimit: 2, timeoutMs: 30_000, workerFile: WORKER, logger: quiet, engineRecordsDir: files.recordsDir,
    ...(poolOptions.memory ? { memoryLimitMb: 400, memoryProbe: () => (over ? 8 * 1024 ** 3 : 64 * 1024 ** 2) } : {}),
    ...(poolOptions.timeoutMs ? { timeoutMs: poolOptions.timeoutMs } : {})
  });
  const report = { scenario: name };
  try {
    assert.equal((await pool.run("echo", { n: 1 })).echo?.n, 1, "setup: the test worker did not answer");

    const controller = new AbortController();
    const dispatchedAt = Date.now();
    let tracked = false;
    let engine = null;
    const sampler = setInterval(() => {
      engine = engine || engineOf(files);
      if (engine && pool.slots[0]?.children?.has(engine.pid)) tracked = true;
    }, 5);
    const job = pool.run("runEngine", { ...payload, lifeMs: STAND_IN_LIFE_MS, markerFile: files.markerFile, pidFile: files.pidFile, beatFile: files.beatFile }, { signal: controller.signal })
      .then(() => null, err => err);

    let closing = null;
    let outcome;
    if (trigger) {
      // Stop the worker once its engine process is running.
      const running = await waitFor(() => engineOf(files) && readText(files.pidFile), 10_000);
      assert.ok(running, "setup: no engine process was running 10 s after the job started, so the stop could not be tested");
      if (trigger === "abort") controller.abort();
      if (trigger === "memory") over = true;
      if (trigger === "close") closing = pool.close();
    }
    if (trigger === "close") {
      await closing; // a running job is not settled by close(); its worker is gone
      outcome = { code: "POOL_CLOSED" };
    } else {
      outcome = await job;
    }
    const stoppedAt = Date.now();
    clearInterval(sampler);
    engine = engine || engineOf(files);

    // Preconditions, each with its own message, so a setup or timing problem is
    // never mistaken for the defect itself.
    assert.ok(outcome, "setup: the job completed instead of being stopped");
    assert.equal(outcome.code ?? outcome.name, expectCode, `setup: expected ${expectCode}, got ${outcome.code || outcome.name || outcome.message}`);
    assert.ok(engine, "setup: the job was stopped before any engine process was created");
    assert.ok(engine.at <= stoppedAt, "setup: the engine was created only after the stop");

    // Give the code every chance: wait until the worker has really exited and its
    // engines are proven gone (bounded), then a grace period.
    const workerExited = outcome.workerExited
      ? await Promise.race([outcome.workerExited.then(() => true), sleep(HOLD_MS + 8000).then(() => false)])
      : "n/a (close)";
    await sleep(GRACE_MS);

    const beatBefore = Number(readText(files.beatFile)) || 0;
    await sleep(500);
    const beatAfter = Number(readText(files.beatFile)) || 0;
    Object.assign(report, {
      enginePid: engine.pid,
      createdBy: engine.createdBy,
      standInOwnPid: Number(readText(files.pidFile)) || null,
      trackedByPoolBeforeStop: tracked,
      createdAtMs: engine.at - dispatchedAt,
      stoppedAtMs: stoppedAt - dispatchedAt,
      workerExited,
      heartbeat: `${beatBefore}->${beatAfter}`,
      aliveAfterStop: pidAlive(engine.pid),
      linuxProcState: isLinux ? procState(engine.pid) : "not checked (not Linux)",
      recordStates: records.list(files.recordsDir).records.map(r => r.record?.state ?? "unreadable")
    });
    t.diagnostic(JSON.stringify(report));

    assert.equal(report.aliveAfterStop, false,
      `P28-06 (${name}): the engine (pid ${engine.pid}, created by the ${engine.createdBy}) is still running ${GRACE_MS} ms after its worker was stopped ` +
      `(heartbeat ${report.heartbeat}; tracked by the pool: ${tracked}; record states: ${report.recordStates.join(",") || "none"})`);
    if (isLinux) assert.equal(report.linuxProcState, "absent", `the engine is not reaped (state ${report.linuxProcState}; "Z" = zombie)`);
    assert.equal(engine.createdBy, "main thread", "the engine must be created (and owned) by the main thread, not the worker");
    assert.equal(tracked, true, "the pool must track the engine's pid from its creation, before any stop");
  } finally {
    await cleanup(files, pool, t);
  }
}

describe("[genuine processes, simulated timing] P28-06: a worker stopped while its engine runs", () => {
  it("job timeout: the engine is killed and reaped although its worker was terminated", async t => {
    await stopScenario(t, {
      name: "timeout",
      poolOptions: { timeoutMs: TIMEOUT_MS },
      payload: { inSpawnAction: "hold", holdMs: HOLD_MS, afterRun: "block" },
      expectCode: "PROCESSING_TIMEOUT"
    });
  });

  it("client abort: the engine is killed and reaped", async t => {
    await stopScenario(t, {
      name: "abort",
      payload: { inSpawnAction: "hold", holdMs: HOLD_MS, afterRun: "block" },
      trigger: "abort",
      expectCode: "AbortedError"
    });
  });

  it("memory-limit termination (injected memory probe, no real memory use): the engine is killed and reaped", async t => {
    await stopScenario(t, {
      name: "memory kill",
      poolOptions: { memory: true },
      payload: { inSpawnAction: "hold", holdMs: HOLD_MS, afterRun: "block" },
      trigger: "memory",
      expectCode: "FILE_TOO_COMPLEX"
    });
  });

  it("pool shutdown (close): the engine is killed and reaped", async t => {
    await stopScenario(t, {
      name: "close",
      payload: { inSpawnAction: "hold", holdMs: HOLD_MS, afterRun: "block" },
      trigger: "close",
      expectCode: "POOL_CLOSED"
    });
  });

  it("worker crash (the worker thread ends itself, no memory stress): the engine is killed and reaped", async t => {
    await stopScenario(t, {
      name: "worker crash",
      payload: { inSpawnAction: "crash", afterRun: "crash" },
      expectCode: "PROCESSING_FAILED"
    });
  });
});

describe("[genuine processes, simulated timing] P28-06: engine requests and normal completion", () => {
  it("a request from a worker the pool has already replaced never starts an engine", async t => {
    const files = tempFiles();
    const pool = new JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, workerFile: WORKER, logger: quiet, engineRecordsDir: files.recordsDir });
    const gate = new SharedArrayBuffer(8);
    const flags = new Int32Array(gate);
    const report = {};
    try {
      assert.equal((await pool.run("echo", { n: 1 })).echo?.n, 1, "setup: the test worker did not answer");
      const controller = new AbortController();
      const job = pool.run("requestWhenReleased", { gate, lifeMs: STAND_IN_LIFE_MS, markerFile: files.markerFile, pidFile: files.pidFile, beatFile: files.beatFile }, { signal: controller.signal })
        .then(() => null, err => err);
      assert.ok(await waitFor(() => pool.slots[0]?.job, 5000), "setup: the job did not start");
      await sleep(200); // the worker is now blocked, waiting for the gate

      // When the pool terminates the replaced worker, first let that worker send its
      // engine request, and give the main thread time to receive it; then terminate.
      const replaced = pool.slots[0].worker;
      // Main-thread engine host (the fix): record each request it receives, and whether
      // it came from a worker the pool had already replaced.
      const requests = [];
      if (typeof pool.runEngineFor === "function") {
        const host = pool.runEngineFor.bind(pool);
        pool.runEngineFor = (slot, worker, ...rest) => {
          requests.push({ fromReplacedWorker: slot.worker !== worker });
          return host(slot, worker, ...rest);
        };
      }
      report.requests = requests;
      const terminate = replaced.terminate.bind(replaced);
      replaced.terminate = async () => {
        report.slotAlreadyReplaced = pool.slots[0].worker !== replaced;
        Atomics.store(flags, 0, 1);
        Atomics.notify(flags, 0);
        report.requestSent = await waitFor(() => Atomics.load(flags, 1) === 1, 10_000);
        await sleep(500);
        return terminate();
      };
      controller.abort(); // the pool replaces the worker, then terminates it
      const outcome = await job;
      assert.equal(outcome?.name, "AbortedError", `setup: expected the abort, got ${outcome?.code || outcome?.message}`);
      await outcome.workerExited;
      await sleep(3000); // a started engine would have written its pid file by now

      Object.assign(report, {
        workerCreatedEngine: Boolean(readText(files.markerFile)),
        mainThreadCreatedEngine: mainSpawns.some(s => s.pidFile === files.pidFile),
        standInStarted: Boolean(readText(files.pidFile)),
        recordFiles: fs.existsSync(files.recordsDir) ? fs.readdirSync(files.recordsDir).length : 0
      });
      t.diagnostic(JSON.stringify(report));
      assert.equal(report.slotAlreadyReplaced, true, "setup: the request must come after the pool replaced the worker");
      assert.equal(report.requestSent, true, "setup: the replaced worker never sent its engine request");
      assert.equal(report.workerCreatedEngine || report.mainThreadCreatedEngine || report.standInStarted, false,
        `a request from a replaced worker started an engine process (worker: ${report.workerCreatedEngine}, main thread: ${report.mainThreadCreatedEngine}, stand-in ran: ${report.standInStarted})`);
      assert.equal(report.recordFiles, 0, "no engine record was written for the refused request");
      assert.deepEqual(requests, [{ fromReplacedWorker: true }], "the request reached the main thread and was refused there (not merely lost)");
    } finally {
      await cleanup(files, pool, t);
    }
  });

  it("normal completion: output and errors reach the worker, tracking is released, and no kill is issued afterwards", async t => {
    const files = tempFiles();
    const pool = new JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, workerFile: WORKER, logger: quiet, engineRecordsDir: files.recordsDir });
    try {
      const base = { afterRun: "await", inSpawnAction: "mark", markerFile: files.markerFile, pidFile: files.pidFile, beatFile: files.beatFile };
      const ok = await pool.run("runEngine", { ...base, lifeMs: 300, text: "out: hello", errText: "err: note" });
      const engine = engineOf(files);
      assert.ok(engine, "setup: no engine process was created");
      assert.deepEqual({ stdout: ok.stdout, stderr: ok.stderr }, { stdout: "out: hello", stderr: "err: note" }, "stdout and stderr reach the worker unchanged");
      assert.equal(engine.createdBy, "main thread");
      assert.equal(pidAlive(engine.pid), false, "the engine has exited");
      assert.equal(pool.slots[0].children.size, 0, "its tracking was released when it finished");

      // A failing engine: its exit code and stderr tail reach the worker as before.
      fs.rmSync(files.pidFile, { force: true });
      const failed = await pool.run("runEngine", { ...base, lifeMs: 100, errText: "err: broken", exitCode: 3 });
      assert.deepEqual(failed.error, { message: "Engine exited with 3", code: null, timedOut: false, stderr: "err: broken" });

      const finishedAt = Date.now();
      await pool.close(); // shutdown after completion must not kill the finished engines' pids
      await sleep(1000);
      const lateKills = kills.filter(k => k.at >= finishedAt);
      t.diagnostic(JSON.stringify({ enginePid: engine.pid, lateKills, linuxProcState: isLinux ? procState(engine.pid) : "not checked (not Linux)" }));
      assert.deepEqual(lateKills, [], "no kill was issued after the engines had finished");
      if (isLinux) assert.equal(procState(engine.pid), "absent", "the finished engine was reaped");
    } finally {
      await cleanup(files, pool, t);
    }
  });
});
