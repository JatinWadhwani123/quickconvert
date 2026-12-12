// JobPool limits for a single small instance (Render Free, Phase 2.7): one job at
// a time, a bounded queue, a bounded queue wait, and worker recycling.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

require("./helpers");
const { JobPool } = require("../services/jobPool");
const env = require("../config/env");

const WORKER = path.join(__dirname, "workers", "misbehave.js");
const quiet = { warn() {}, error() {}, info() {} };
const outcome = promise => promise.then(() => "ok", err => `${err.status} ${err.code}`);

describe("job pool on a single small instance", () => {
  it("defaults are sized for a 512 MB / 0.1 CPU instance", () => {
    // helpers.js sets JOB_CONCURRENCY=2 for the test suite, so read the real
    // defaults in a fresh process with none of the JOB_* variables set.
    const fresh = require("child_process").spawnSync(process.execPath, ["-e", `
      process.env.NODE_ENV = "test"; process.env.MONGO_URI = "mongodb://x/y"; process.env.JWT_SECRET = "x".repeat(40);
      for (const k of ["JOB_CONCURRENCY","JOB_QUEUE_LIMIT","JOB_QUEUE_WAIT_SECONDS","JOB_TIMEOUT_SECONDS","JOB_MEMORY_LIMIT_MB","JOB_HEAP_MB","JOB_RECYCLE_RSS_MB"]) delete process.env[k];
      const env = require(${JSON.stringify(path.join(__dirname, "..", "config", "env.js"))});
      console.log(JSON.stringify({ c: env.jobConcurrency, q: env.JOB_QUEUE_LIMIT, w: env.jobQueueWaitMs, t: env.jobTimeoutMs, m: env.jobMemoryLimitMb, h: env.jobHeapMb, r: env.jobRecycleAboveMb, src: env.memoryDetection.source, container: env.memoryDetection.containerLimitMb }));
    `], { encoding: "utf8" });
    const d = JSON.parse(fresh.stdout.trim());
    assert.equal(d.c, 1, "one conversion at a time");
    assert.equal(d.q, 3, "short queue");
    assert.equal(d.w, 20_000);
    assert.ok(d.t + d.w <= 100_000, "queue wait + processing fits the proxy's 100 s");
    if (d.container) {
      assert.equal(d.m, Math.floor(d.container * 0.8));
    } else {
      assert.equal(d.m, 400, "no container limit visible → 400 MB, safe on 512 MB");
      assert.equal(d.src, "default (no container limit visible)");
    }
    assert.equal(d.h, Math.max(128, Math.min(512, Math.floor(d.m / 2))));
    assert.equal(d.r, Math.floor(d.m * 0.8), "recycling is a safety valve, not after every job");
    assert.ok(env.jobQueueWaitMs > 0);
  });

  it("runs one job at a time, queues up to the limit and refuses the rest immediately", async () => {
    const pool = new JobPool({ size: 1, queueLimit: 2, queueWaitMs: 10_000, timeoutMs: 10_000, workerFile: WORKER, logger: quiet });
    const started = Date.now();
    const jobs = Array.from({ length: 5 }, () => outcome(pool.run("sleep", { ms: 150 })));
    const results = await Promise.all(jobs);
    assert.deepEqual(results, ["ok", "ok", "ok", "503 SERVER_BUSY", "503 SERVER_BUSY"]);
    assert.ok(Date.now() - started >= 400, "the three accepted jobs ran one after another");
    await pool.close();
  });

  it("a queued job that waits too long is refused as busy instead of hanging", async () => {
    const pool = new JobPool({ size: 1, queueLimit: 5, queueWaitMs: 200, timeoutMs: 10_000, workerFile: WORKER, logger: quiet });
    const first = outcome(pool.run("sleep", { ms: 800 }));
    const queued = pool.run("sleep", { ms: 10 }).then(() => "ok", err => err);
    const err = await queued;
    assert.equal(err.status, 503);
    assert.equal(err.code, "SERVER_BUSY");
    assert.equal(err.retryAfter, 30);
    assert.equal(await first, "ok", "the running job is unaffected");
    assert.equal(pool.stats().queueTimeouts, 1);
    assert.equal(pool.stats().queued, 0);
    await pool.close();
  });

  it("recycles the worker after a job when the process is above the threshold", async () => {
    const always = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 10_000, recycleAboveMb: 1, workerFile: WORKER, logger: quiet });
    const a = (await always.run("sleep", { ms: 1 })).threadId;
    const b = (await always.run("sleep", { ms: 1 })).threadId;
    assert.notEqual(a, b, "a fresh worker ran the second job");
    assert.equal(always.stats().recycles >= 1, true);
    await always.close();

    const never = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 10_000, recycleAboveMb: 0, workerFile: WORKER, logger: quiet });
    const c = (await never.run("sleep", { ms: 1 })).threadId;
    const d = (await never.run("sleep", { ms: 1 })).threadId;
    assert.equal(c, d, "recycling off: the same worker is reused");
    await never.close();
  });

  // Memory readings are faked with memoryProbe so these run the same on any OS.
  const fakeMemory = start => {
    const state = { mb: start, rising: false };
    const probe = () => { if (state.rising) state.mb += 2; return state.mb * 1024 * 1024; };
    return { state, probe };
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  it("while a job runs and memory is high, a second job waits until memory falls", async t => {
    const mem = fakeMemory(200);
    const pool = new JobPool({ size: 2, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const running = outcome(pool.run("sleep", { ms: 2000 }));
    await sleep(100);
    mem.state.mb = 380; // above the start gate (85% of 400 = 340), below the kill limit
    const started = Date.now();
    setTimeout(() => { mem.state.mb = 200; }, 400);
    assert.equal(await outcome(pool.run("sleep", { ms: 1 })), "ok");
    assert.ok(Date.now() - started >= 380, "waited for memory to fall");
    assert.ok(pool.stats().admissionDelays >= 1);
    assert.equal(await running, "ok");
  });

  it("while a job runs and memory never falls, a second job is refused as busy within the queue wait", async t => {
    const mem = fakeMemory(200);
    const pool = new JobPool({ size: 2, queueLimit: 3, queueWaitMs: 300, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const running = outcome(pool.run("sleep", { ms: 1200 }));
    await sleep(100);
    mem.state.mb = 390;
    assert.equal(await outcome(pool.run("sleep", { ms: 1 })), "503 SERVER_BUSY");
    assert.equal(await running, "ok");
  });

  it("with nothing running, a job is admitted although RSS stays high (Linux keeps freed memory)", async t => {
    const mem = fakeMemory(380); // retained by the allocator; the next job reuses it
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 2000, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    assert.equal(await outcome(pool.run("sleep", { ms: 1 })), "ok");
    assert.equal(await outcome(pool.run("sleep", { ms: 1 })), "ok", "no permanent busy state");
  });

  it("the watchdog acts on the probe (container memory), not only on this process's RSS", async () => {
    const mem = fakeMemory(150);
    const pool = new JobPool({ size: 1, queueLimit: 3, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    const job = outcome(pool.run("sleep", { ms: 3000 }));
    await sleep(150);
    mem.state.mb = 450; // e.g. a child process or an npm parent pushed the container up
    assert.equal(await job, "422 FILE_TOO_COMPLEX");
    assert.equal(pool.stats().memoryKills, 1);

    // Right after the kill the next job waits (cool-down + gate) instead of starting on top.
    const next = outcome(pool.run("sleep", { ms: 1 }));
    await sleep(300);
    assert.equal(pool.stats().active, 0, "not started while memory is still high");
    mem.state.mb = 150;
    assert.equal(await next, "ok");
    await pool.close();
  });

  it("during the cool-down after a kill, a job whose memory keeps rising is still stopped", async () => {
    const mem = fakeMemory(150);
    const pool = new JobPool({ size: 2, queueLimit: 3, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    const a = outcome(pool.run("sleep", { ms: 3000 }));
    const b = outcome(pool.run("sleep", { ms: 3000 }));
    await sleep(150);
    mem.state.mb = 450;
    mem.state.rising = true; // the second job keeps allocating
    const results = await Promise.all([a, b]);
    assert.deepEqual(results, ["422 FILE_TOO_COMPLEX", "422 FILE_TOO_COMPLEX"]);
    await pool.close();
  });

  it("memory stuck above the limit with no job running asks for a restart; memory that falls does not", async t => {
    const mem = fakeMemory(150);
    const stuck = [];
    const pool = new JobPool({ size: 1, queueLimit: 3, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, stuckAfterMs: 300, onMemoryStuck: info => stuck.push(info), workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const job = outcome(pool.run("sleep", { ms: 2000 }));
    await sleep(100);
    mem.state.mb = 450;
    assert.equal(await job, "422 FILE_TOO_COMPLEX");
    await sleep(500);
    assert.equal(stuck.length, 1, "restart requested after stuckAfterMs");
    assert.equal(Math.round(stuck[0].inUseBytes / 1024 / 1024), 450);

    const healthy = [];
    const mem2 = fakeMemory(150);
    const pool2 = new JobPool({ size: 1, queueLimit: 3, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem2.probe, stuckAfterMs: 300, onMemoryStuck: info => healthy.push(info), workerFile: WORKER, logger: quiet });
    t.after(() => pool2.close());
    const job2 = outcome(pool2.run("sleep", { ms: 2000 }));
    await sleep(100);
    mem2.state.mb = 450;
    assert.equal(await job2, "422 FILE_TOO_COMPLEX");
    mem2.state.mb = 250; // returned to the OS in time
    await sleep(500);
    assert.equal(healthy.length, 0);
  });

  it("during the cool-down, memory that is merely slow to fall does not kill the other job", async () => {
    const mem = fakeMemory(150);
    const pool = new JobPool({ size: 2, queueLimit: 3, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    const a = outcome(pool.run("sleep", { ms: 1500 }));
    const b = outcome(pool.run("sleep", { ms: 1500 }));
    await sleep(150);
    mem.state.mb = 450;
    await sleep(100); // first kill happens here
    mem.state.mb = 430; // falling, still above the limit
    setTimeout(() => { mem.state.mb = 200; }, 500); // back to normal inside the 750 ms cool-down
    const results = (await Promise.all([a, b])).sort();
    assert.deepEqual(results, ["422 FILE_TOO_COMPLEX", "ok"]);
    await pool.close();
  });
});

// P28-02: a stopped worker can stay alive (holding its memory) while native work it
// had started finishes; terminate() cannot interrupt that (measured with a real 12 MP
// sharp job: exit 2.6 s after terminate()). Here the delay is made deterministic and
// cost-free: the test makes the stopped worker's terminate() call the real one only
// after a delay (or never), so its "exit" event really comes late.
describe("stopped workers that are slow to exit (P28-02)", () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const capture = () => {
    const warnings = [];
    return { warnings, logger: { warn: (fields, message) => warnings.push({ fields, message }), error() {}, info() {} } };
  };
  // Delays the current worker's real exit by `ms` (Infinity: until release()).
  function delayExit(pool, ms) {
    const worker = pool.slots[0].worker;
    const realTerminate = worker.terminate.bind(worker);
    let release = null;
    const gate = ms === Infinity ? new Promise(resolve => { release = resolve; }) : sleep(ms);
    const state = { worker, threadId: worker.threadId, exitedAt: null };
    worker.once("exit", () => { state.exitedAt = Date.now(); });
    worker.terminate = () => gate.then(realTerminate);
    state.release = () => { release?.(); return realTerminate(); };
    return state;
  }
  const fakeMemory = start => {
    const state = { mb: start };
    return { state, probe: () => state.mb * 1024 * 1024 };
  };
  const settledAt = promise => {
    const tracked = promise.then(value => ({ value, at: Date.now() }), error => ({ error, at: Date.now() }));
    tracked.done = false;
    tracked.then(() => { tracked.done = true; });
    return tracked;
  };

  it("after an abort, the next job is admitted only once the stopped worker has really exited", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, terminateWaitMs: 200, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const controller = new AbortController();
    const first = settledAt(pool.run("sleep", { ms: 5000 }, { signal: controller.signal }));
    await sleep(200);
    const old = delayExit(pool, 900);
    controller.abort();
    const { error } = await first;
    assert.equal(error.name, "AbortedError");

    const next = settledAt(pool.run("sleep", { ms: 1 }));
    await sleep(500);
    assert.equal(old.exitedAt, null, "the stopped worker is still alive");
    assert.equal(next.done, false, "the next job has not run while it is still alive");
    assert.equal(pool.stats().active, 0, "no job started while it is still alive");
    assert.equal(pool.stats().exitingWorkers, 1);
    assert.ok(pool.stats().admissionDelays >= 1);

    const done = await next;
    assert.ok(done.value, "the next job ran");
    assert.ok(old.exitedAt && done.at >= old.exitedAt, "it ran after the old worker exited");
    assert.notEqual(done.value.threadId, old.threadId, "on the replacement worker");
    assert.equal(pool.stats().exitingWorkers, 0);
    // The job's files: the stop was not confirmed within terminateWaitMs (files are
    // held), and workerExited resolves only once the worker has really exited.
    assert.equal(await error.workerStopped, false);
    await error.workerExited;
    assert.ok(old.exitedAt, "workerExited resolved after the real exit");
  });

  // Stage 4.8: a queued job aborted while admission is held (nothing running) leaves the
  // pool idle; anyone waiting in onIdle() must be told at once, not only after some
  // later job finishes.
  it("aborting the only queued job while nothing runs resolves onIdle() at once", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, terminateWaitMs: 200, workerFile: WORKER, logger: quiet });
    const first = new AbortController();
    const running = settledAt(pool.run("sleep", { ms: 5000 }, { signal: first.signal }));
    await sleep(200);
    const old = delayExit(pool, Infinity); // admission stays held until release()
    t.after(async () => { await old.release(); await pool.close(); });
    first.abort();
    await running;

    const second = new AbortController();
    const queued = settledAt(pool.run("sleep", { ms: 1 }, { signal: second.signal }));
    await sleep(100);
    assert.equal(pool.stats().active, 0, "nothing runs");
    assert.equal(pool.stats().queued, 1, "the job is held in the queue");
    const idle = settledAt(pool.onIdle());
    await sleep(50);
    assert.equal(idle.done, false, "not idle while a job is queued");

    second.abort();
    assert.equal((await queued).error?.name, "AbortedError");
    await sleep(100);
    assert.equal(pool.stats().queued, 0);
    assert.equal(idle.done, true, "onIdle() resolved once the pool became idle");
    assert.equal(old.exitedAt, null, "the stopped worker is still alive (no other event resolved it)");
  });

  it("after a timeout, the next job waits for the stopped worker's exit", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 600, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const first = outcome(pool.run("sleep", { ms: 5000 }));
    await sleep(200);
    const old = delayExit(pool, 1000);
    assert.equal(await first, "503 PROCESSING_TIMEOUT");
    const next = settledAt(pool.run("sleep", { ms: 1 }));
    await sleep(500);
    assert.equal(old.exitedAt, null);
    assert.equal(next.done, false, "the next job has not run while the timed-out worker is still alive");
    assert.equal(pool.stats().active, 0, "not started while the timed-out worker is still alive");
    const done = await next;
    assert.ok(done.value && old.exitedAt && done.at >= old.exitedAt);
  });

  it("after a watchdog kill, the next job waits for the exit even when memory is already low again", async t => {
    const mem = fakeMemory(150);
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, memoryLimitMb: 400, memoryProbe: mem.probe, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const first = outcome(pool.run("sleep", { ms: 5000 }));
    await sleep(200);
    const old = delayExit(pool, 1600);
    mem.state.mb = 450;
    assert.equal(await first, "422 FILE_TOO_COMPLEX");
    mem.state.mb = 150; // the probe already reads low: only the exit gate holds the job
    const next = settledAt(pool.run("sleep", { ms: 1 }));
    await sleep(1100); // past the 750 ms cool-down
    assert.equal(old.exitedAt, null);
    assert.equal(next.done, false, "the next job has not run while the killed worker is still alive");
    assert.equal(pool.stats().active, 0, "not started while the killed worker is still alive");
    const done = await next;
    assert.ok(done.value && old.exitedAt && done.at >= old.exitedAt);
    assert.equal(pool.stats().memoryKills, 1);
  });

  it("workers that exit quickly add no noticeable delay (recycling after every job)", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 5, queueWaitMs: 5000, timeoutMs: 10_000, recycleAboveMb: 1, workerFile: WORKER, logger: quiet });
    t.after(() => pool.close());
    const threads = new Set();
    const started = Date.now();
    for (let i = 0; i < 5; i += 1) threads.add((await pool.run("sleep", { ms: 1 })).threadId);
    const elapsed = Date.now() - started;
    assert.equal(threads.size, 5, "each job ran on a fresh worker");
    assert.ok(pool.stats().recycles >= 4);
    assert.ok(elapsed < 5000, `5 recycled jobs took ${elapsed} ms`);
    await sleep(100);
    assert.equal(pool.stats().exitingWorkers, 0);
  });

  it("a stopped worker that never exits blocks admission for queueWaitMs only, with a warning, and stays tracked", async t => {
    const log = capture();
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 400, timeoutMs: 10_000, workerFile: WORKER, logger: log.logger });
    let old = null;
    t.after(async () => { await old?.release(); await pool.close(); });
    const controller = new AbortController();
    const first = settledAt(pool.run("sleep", { ms: 5000 }, { signal: controller.signal }));
    await sleep(200);
    old = delayExit(pool, Infinity);
    controller.abort();
    assert.equal((await first).error?.name, "AbortedError");
    for (const entry of pool.exiting.values()) assert.equal(entry.timer.hasRef(), false, "the gate timer does not keep the process alive");
    await sleep(150);
    assert.equal(pool.waitingForExit(), true, "within the wait: admission blocked");
    await sleep(400);
    assert.equal(pool.waitingForExit(), false, "after queueWaitMs: admission resumes");
    const warned = log.warnings.filter(w => /still not exited/.test(w.message));
    assert.equal(warned.length, 1, "one clear warning");
    assert.ok(warned[0].fields.waitedMs >= 400);
    assert.equal(await outcome(pool.run("sleep", { ms: 1 })), "ok", "jobs run again");
    assert.equal(pool.stats().exitingWorkers, 1, "still tracked until it really exits");
    await old.release();
    await sleep(50);
    assert.equal(pool.stats().exitingWorkers, 0);
  });

  it("a job already queued is refused as busy if the stopped worker outlasts its queue wait", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 600, timeoutMs: 10_000, workerFile: WORKER, logger: quiet });
    let old = null;
    t.after(async () => { await old?.release(); await pool.close(); });
    const controller = new AbortController();
    const first = outcome(pool.run("sleep", { ms: 5000 }, { signal: controller.signal }));
    await sleep(100);
    const queued = outcome(pool.run("sleep", { ms: 1 })); // waits behind the first job
    await sleep(100);
    old = delayExit(pool, Infinity);
    controller.abort();
    await first;
    assert.equal(await queued, "503 SERVER_BUSY");
    assert.equal(pool.stats().queueTimeouts, 1);
    assert.equal(pool.stats().active, 0);
  });

  it("closing while a stopped worker is still exiting: prompt, queue refused, and its late exit starts nothing", async t => {
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, workerFile: WORKER, logger: quiet });
    let old = null;
    t.after(async () => { await old?.release(); await pool.close(); }); // never leave the stand-in running
    const controller = new AbortController();
    const first = outcome(pool.run("sleep", { ms: 5000 }, { signal: controller.signal }));
    await sleep(200);
    old = delayExit(pool, Infinity);
    controller.abort();
    await first;
    const queued = outcome(pool.run("sleep", { ms: 1 }));
    await sleep(100);
    const started = Date.now();
    await pool.close();
    assert.ok(Date.now() - started < 2000, "close() does not wait for the stopped worker");
    assert.equal(await queued, "503 SHUTTING_DOWN");
    await old.release();
    await sleep(100);
    assert.equal(pool.stats().exitingWorkers, 0);
    assert.equal(pool.slots[0].worker, null, "no worker was started after close");
    assert.equal(pool.stats().active, 0);
  });

  it("a crashed worker (already exited) does not hold admission; crash back-off is unchanged", async t => {
    const fs = require("fs");
    const os = require("os");
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-p2802-"));
    const pool = new JobPool({ size: 1, queueLimit: 3, queueWaitMs: 5000, timeoutMs: 10_000, workerFile: path.join(__dirname, "workers", "lifecycle.js"), logger: quiet });
    t.after(async () => { await pool.close(); fs.rmSync(workDir, { recursive: true, force: true }); });
    const crash = { options: { level: "crash" }, workDir };
    assert.equal(await outcome(pool.run("compressPdf", crash)), "500 PROCESSING_FAILED");
    await sleep(50);
    assert.equal(pool.stats().exitingWorkers, 0, "an exited worker is not waited for");
    assert.equal(pool.slots[0].failures, 1, "counted as an unexpected failure, as before");
    assert.equal(await outcome(pool.run("compressPdf", { options: { level: "ok" }, workDir })), "ok");
    assert.equal(pool.healthy, true);
  });
});

describe("container (cgroup) memory reader", () => {
  const fs = require("fs");
  const os = require("os");
  const { createContainerMemory, parseStat } = require("../utils/containerMemory");

  it("reads cgroup v2: limit, charged total and unreclaimable (anon + shmem + kernel, not page cache)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qc-cg2-"));
    fs.writeFileSync(path.join(root, "memory.max"), "536870912\r\n");
    fs.writeFileSync(path.join(root, "memory.current"), "400000000\r\n");
    fs.writeFileSync(path.join(root, "memory.stat"), "anon 250000000\r\nfile 140000000\r\nshmem 10000000\r\nkernel 5000000\r\n");
    const cg = createContainerMemory(root);
    assert.equal(cg.version, 2);
    assert.deepEqual(cg.read(), { version: 2, limitBytes: 536870912, currentBytes: 400000000, unreclaimableBytes: 265000000 });
    assert.equal(cg.unreclaimableBytes(), 265000000);
    assert.equal(cg.limited, true);
    fs.writeFileSync(path.join(root, "memory.max"), "max\r\n");
    assert.equal(cg.read().limitBytes, null, "no limit");
    assert.equal(cg.limited, false, "a cgroup without a limit is not used as the watchdog metric");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads cgroup v1 (total_rss + total_shmem) and ignores the 'unlimited' sentinel", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qc-cg1-"));
    fs.mkdirSync(path.join(root, "memory"));
    fs.writeFileSync(path.join(root, "memory", "memory.limit_in_bytes"), "9223372036854771712\r\n");
    fs.writeFileSync(path.join(root, "memory", "memory.usage_in_bytes"), "300000000\r\n");
    fs.writeFileSync(path.join(root, "memory", "memory.stat"), "cache 100000000\r\nrss 1\r\ntotal_rss 180000000\r\ntotal_shmem 0\r\ntotal_cache 100000000\r\n");
    const cg = createContainerMemory(root);
    assert.equal(cg.version, 1);
    assert.equal(cg.read().limitBytes, null);
    assert.equal(cg.unreclaimableBytes(), 180000000);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("returns nothing when there are no cgroup files (Windows, macOS, unreadable)", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "qc-cg0-"));
    const cg = createContainerMemory(empty);
    assert.equal(cg.available, false);
    assert.equal(cg.read(), null);
    assert.equal(cg.unreclaimableBytes(), null);
    assert.deepEqual(parseStat("anon 5\r\nbad line\r\n"), { anon: 5 });
    fs.rmSync(empty, { recursive: true, force: true });
  });
});
