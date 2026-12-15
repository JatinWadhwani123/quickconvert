const path = require("path");
const { Worker, MessageChannel } = require("worker_threads");

const { HttpError, unavailable, deserializeError } = require("../utils/httpError");
const { killTree, killTreeSync, killGroup, run: runEngine, serializeEngineError } = require("../utils/engines");
const { groupState, ENGINES_DIR } = (() => {
  const records = require("../utils/engineRecords");
  return { groupState: records.groupState, ENGINES_DIR: records.ENGINES_DIR };
})();
const { createContainerMemory } = require("../utils/containerMemory");

const WORKER_FILE = path.join(__dirname, "worker.js");
const MB = 1024 * 1024;

class AbortedError extends Error {
  constructor() {
    super("Job aborted by client");
    this.name = "AbortedError";
  }
}

// The crash itself is logged above; the user gets a clear, retryable error.
function workerCrashed() {
  return new HttpError(500, "Processing failed unexpectedly. Please try again.", "PROCESSING_FAILED");
}

function tooMuchMemory() {
  return new HttpError(
    422,
    "This file needs more memory to process than QuickConvert allows. It may be damaged, deliberately malformed, or simply too complex.",
    "FILE_TOO_COMPLEX"
  );
}

// A native engine counts as stopped only when its whole process group is proven
// gone (POSIX), or on Windows its own process (descendants are not verifiable there;
// their job folders are kept by the engine records, see utils/engineRecords.js).
const engineGone = pid => groupState(pid) === "gone";

// Resolves true once the worker thread has exited and every native child process
// it started is gone; false if that is not confirmed within waitMs. Never rejects.
// Bounded: it only decides how quickly the user gets the error response.
function confirmStopped(worker, childPids, waitMs) {
  const deadline = Date.now() + waitMs;
  const threadDone = worker
    ? new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), waitMs);
      timer.unref?.();
      worker.terminate().then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
    })
    : Promise.resolve(true);
  const childrenDone = new Promise(resolve => {
    const check = () => {
      if (childPids.every(engineGone)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 25).unref?.();
    };
    check();
  });
  return Promise.all([threadDone, childrenDone]).then(([thread, children]) => thread && children);
}

// Resolves (true) only when the worker thread has really exited AND every native
// engine it started is proven gone. NO time limit: if that never happens it never
// resolves, and the job's files are never deleted. Never rejects.
function waitExited(worker, childPids) {
  const thread = worker ? worker.qcExited : Promise.resolve();
  const engines = new Promise(resolve => {
    const check = () => {
      if (childPids.every(engineGone)) return resolve();
      setTimeout(check, 250).unref?.();
    };
    check();
  });
  return Promise.all([thread, engines]).then(() => true);
}

// A job whose worker was stopped mid-job (timeout, memory kill, abort, crash) may
// still have been writing into its work directory. The error carries two promises:
//  * workerStopped: whether the stop was confirmed within terminateWaitMs (bounded);
//  * workerExited: resolves only once the worker and its engines are really gone.
// The request handler deletes nothing before one of them confirms it.
// Non-enumerable, so they never appear in logs or responses.
function withWorkerStop(error, stop) {
  Object.defineProperty(error, "workerStopped", { value: stop.stopped, enumerable: false });
  Object.defineProperty(error, "workerExited", { value: stop.exited, enumerable: false });
  return error;
}

// Kills one tracked engine. Once its own process has exited (and was reaped) its pid
// may belong to an unrelated process, so only its group is killed then (POSIX), or
// nothing (Windows), never the pid itself.
function killEngine(slot, pid, sync = false) {
  if (slot.exitedChildren?.has(pid)) return killGroup(pid);
  return sync ? killTreeSync(pid) : killTree(pid);
}

// Resolves once every given engine is proven gone, or after waitMs. Never rejects.
function enginesGone(childPids, waitMs) {
  const deadline = Date.now() + waitMs;
  return new Promise(resolve => {
    const check = () => {
      if (childPids.every(engineGone) || Date.now() >= deadline) return resolve();
      setTimeout(check, 25).unref?.();
    };
    check();
  });
}

// Process exit (including the 25 s forced exit and fatal errors): kill every engine
// still tracked, synchronously. Their records stay; a later cleanup verifies them.
const livePools = new Set();
process.once("exit", () => {
  for (const pool of livePools) {
    for (const slot of pool.slots) {
      for (const pid of slot.children) killEngine(slot, pid, true);
    }
  }
});

// A small fixed-size worker_threads pool. CPU-heavy PDF/image work runs here so
// the main thread keeps serving pages and API requests.
//
// Resource protection (defence in depth behind the per-tool limits):
//  * each worker has a V8 heap cap (resourceLimits): a runaway JS heap ends that
//    worker with ERR_WORKER_OUT_OF_MEMORY instead of the whole server;
//  * a watchdog samples memory while jobs run: the larger of this process's RSS
//    and, on Linux, the container's unreclaimable memory (cgroup anon + shmem,
//    which also counts child processes and an npm parent). Above memoryLimitMb it
//    terminates the worker holding the most heap + external (Buffer) memory;
//  * a queued job is only started while memory is below admitBelowMb and not
//    right after a memory kill, so it cannot start on top of memory that has not
//    been returned yet (it waits, bounded by queueWaitMs);
//  * native child processes a job starts (Ghostscript, LibreOffice) are created,
//    tracked and reaped by the MAIN thread on the worker's behalf (P28-06), and
//    killed when its job is stopped (timeout, abort, watchdog, crash, shutdown);
//  * a worker that keeps dying right after start is restarted with exponential
//    backoff, and after repeated failures the pool reports itself unhealthy.
class JobPool {
  constructor({
    size,
    queueLimit,
    timeoutMs,
    // Longest a job may wait in the queue before it is refused as "busy". Without
    // it, on a single small instance a queued request could wait far beyond the
    // proxy's 100-second limit and the user would get an opaque gateway error.
    queueWaitMs = 20_000,
    heapMb = 512,
    memoryLimitMb = 1536,
    memoryCheckMs = 25,
    // After a job, if the process is still above this RSS, the worker is replaced
    // by a fresh one so the libraries and buffers it accumulated are released
    // before the next job (important on 512 MB instances). 0 disables it.
    recycleAboveMb = 0,
    // If memory stays above memoryLimitMb with NO job running for this long, the
    // pool calls onMemoryStuck (server.js restarts the process gracefully): every
    // job would otherwise be refused until someone restarts the service.
    stuckAfterMs = 30_000,
    onMemoryStuck = null,
    // Start a queued job only below this (default 85% of memoryLimitMb).
    admitBelowMb = null,
    // Returns the memory in use, in bytes. Injectable for tests.
    memoryProbe = null,
    // How long to wait for a stopped worker (and its native children) to exit
    // before its job's temporary files are left for the periodic sweep instead.
    terminateWaitMs = 2000,
    // Where workers' native engines record themselves (default: this process's
    // upload folder, uploads/p-<id>/.engines). Without it no engine is started.
    engineRecordsDir = null,
    workerFile = WORKER_FILE,
    logger = console
  }) {
    this.terminateWaitMs = terminateWaitMs;
    this.engineRecordsDir = engineRecordsDir;
    livePools.add(this);
    this.size = size;
    this.queueLimit = queueLimit;
    this.timeoutMs = timeoutMs;
    this.queueWaitMs = queueWaitMs;
    this.heapMb = heapMb;
    this.memoryLimitBytes = memoryLimitMb * MB;
    this.memoryCheckMs = memoryCheckMs;
    this.admitBelowBytes = (admitBelowMb ?? Math.floor(memoryLimitMb * 0.85)) * MB;
    this.memorySource = "probe";
    if (memoryProbe) {
      this.memoryInUse = memoryProbe;
    } else {
      // Inside a memory-limited container (Linux), measure what the host's OOM killer
      // counts; elsewhere (Windows, macOS, no limit) the process RSS.
      const container = createContainerMemory();
      this.memorySource = container.limited ? "cgroup" : "rss";
      this.memoryInUse = this.memorySource === "cgroup"
        ? () => container.unreclaimableBytes() || process.memoryUsage.rss()
        : () => process.memoryUsage.rss();
    }
    this.lastKillBytes = 0;
    this.stuckAfterMs = stuckAfterMs;
    this.onMemoryStuck = onMemoryStuck;
    // Stage 8.2: set by server.js to log pdf-lib parser warnings as one structured line.
    this.onParserWarnings = null;
    this.stuckTimer = null;
    this.admissionDelays = 0;
    this.pumpTimer = null;
    this.recycleAboveBytes = recycleAboveMb * MB;
    this.recycles = 0;
    this.workerFile = workerFile;
    this.logger = logger;
    this.slots = [];
    this.queue = [];
    this.nextId = 1;
    this.closed = false;
    this.idleWaiters = [];
    this.watchdog = null;
    this.watchdogBusy = false;
    this.watchdogCooldownUntil = 0;
    this.memoryKills = 0;
    // Stopped workers that have not exited yet (P28-02), see trackExiting().
    this.exiting = new Map();
  }

  get activeCount() {
    return this.slots.filter(slot => slot.job).length;
  }

  get queuedCount() {
    return this.queue.length;
  }

  get healthy() {
    return !this.slots.length || this.slots.some(slot => slot.failures < 3);
  }

  stats() {
    return {
      workers: this.slots.length,
      size: this.size,
      active: this.activeCount,
      queued: this.queuedCount,
      healthy: this.healthy,
      memoryKills: this.memoryKills,
      queueTimeouts: this.queueTimeouts || 0,
      recycles: this.recycles,
      admissionDelays: this.admissionDelays,
      exitingWorkers: this.exiting.size,
      memorySource: this.memorySource
    };
  }

  spawnSlot() {
    const slot = { worker: null, job: null, children: new Set(), exitedChildren: new Set(), failures: 0, restartTimer: null, startedAt: 0 };
    this.slots.push(slot);
    this.startWorker(slot);
    return slot;
  }

  startWorker(slot) {
    if (!this.engineRecordsDir) this.engineRecordsDir = path.join(require("../middleware/upload").uploadRoot, ENGINES_DIR);
    // The worker's engine requests arrive on a port of their own, apart from its jobs.
    const { port1: engineRequests, port2: engineHostPort } = new MessageChannel();
    const worker = new Worker(this.workerFile, {
      resourceLimits: { maxOldGenerationSizeMb: this.heapMb },
      workerData: { engineRecordsDir: this.engineRecordsDir, engineHostPort },
      transferList: [engineHostPort]
    });
    worker.qcExited = new Promise(resolve => worker.once("exit", resolve));
    // This worker's engines: own sets, so an engine that settles after its worker was
    // replaced never touches the next worker's tracking.
    const children = new Set();
    const exitedChildren = new Set();
    slot.children = children;
    slot.exitedChildren = exitedChildren;
    engineRequests.on("message", message => this.runEngineFor(slot, worker, engineRequests, message, children, exitedChildren));
    engineRequests.unref();
    worker.once("exit", () => engineRequests.close());
    // Counted until it has exited: its engine-record writes may be in progress
    // (the exit hook relies on this, see utils/uploadOwner.js).
    require("../utils/uploadOwner").trackRecordWriter(worker);
    slot.worker = worker;
    slot.startedAt = Date.now();
    // A worker that stays up for a few seconds has recovered: clear the failure count.
    const stable = setTimeout(() => {
      if (slot.worker === worker) slot.failures = 0;
    }, 5000);
    stable.unref();
    worker.once("exit", () => clearTimeout(stable));

    worker.on("message", message => {
      if (message?.type === "child") {
        if (slot.worker !== worker) {
          // Late, from a replaced worker. A late "start" is an engine nobody tracks:
          // kill it. A late "exit" says its process has already exited, so its pid
          // may now belong to an unrelated process: never kill on it.
          if (message.action === "start") killTree(message.pid);
          return;
        }
        if (message.action === "start") slot.children.add(message.pid);
        else slot.children.delete(message.pid);
        return;
      }
      const job = slot.job;
      if (!job || message.id !== job.id || slot.worker !== worker) return;
      slot.failures = 0;
      // Stage 8.2: pdf-lib's plain-text warnings, counted in the worker (services/worker.js).
      if (message.parserWarnings) {
        const info = { tool: job.tool, count: message.parserWarnings };
        if (this.onParserWarnings) this.onParserWarnings(info);
        else this.logger.info?.(info, "PDF parser warnings");
      }
      this.finish(slot, job, message.ok ? null : deserializeError(message.error), message.result);
    });

    worker.on("error", err => {
      if (slot.worker !== worker) return;
      const outOfMemory = err?.code === "ERR_WORKER_OUT_OF_MEMORY";
      if (outOfMemory) this.logger.warn?.({ heapMb: this.heapMb }, "Job worker hit its heap limit");
      else this.logger.error?.({ err }, "Job worker crashed");
      const job = slot.job;
      const stop = this.retire(slot, { unexpected: !outOfMemory });
      if (job) this.finish(slot, job, withWorkerStop(outOfMemory ? tooMuchMemory() : workerCrashed(), stop));
    });

    worker.on("exit", () => {
      if (slot.worker !== worker) return; // already replaced
      const job = slot.job;
      const stop = this.retire(slot, { unexpected: true });
      if (job) this.finish(slot, job, withWorkerStop(workerCrashed(), stop));
    });
  }

  // Runs an engine a worker asked for, in this (main) thread: it is tracked from the
  // moment spawn() returns, killed if the job is stopped, and reaped here. A request
  // from a worker that has been stopped or replaced (or after close) starts nothing.
  runEngineFor(slot, worker, port, message, children, exitedChildren) {
    if (message?.type !== "engine-run") return;
    const reply = (body, transfer) => {
      try {
        port.postMessage({ type: "engine-result", id: message.id, ...body }, transfer);
      } catch {
        // the worker is gone
      }
    };
    if (this.closed || slot.worker !== worker) {
      reply({ ok: false, error: { message: "Engine not started: its job has been stopped", code: "ENGINE_STOPPED" } });
      return;
    }
    const { timeoutMs, cwd, env, workDir = null } = message.options || {};
    runEngine(message.file, message.args, {
      timeoutMs, cwd, env, workDir, recordsDir: this.engineRecordsDir, rawOutput: true,
      onSpawn: pid => children.add(pid),
      onExit: pid => exitedChildren.add(pid),
      onSettled: pid => {
        children.delete(pid);
        exitedChildren.delete(pid);
      }
    }).then(
      ({ stdout, stderr }) => reply({ ok: true, stdout, stderr }, [stdout.buffer, stderr.buffer]),
      err => reply({ ok: false, error: serializeEngineError(err) })
    );
  }

  // Stops the slot's worker and its native children, then starts a fresh worker:
  // immediately after a deliberate stop, with backoff after an unexpected death.
  // Returns { stopped, exited } (see withWorkerStop).
  retire(slot, { unexpected = false } = {}) {
    const old = slot.worker;
    slot.worker = null;
    const childPids = [...slot.children];
    for (const pid of childPids) killEngine(slot, pid);
    slot.children.clear();
    const stop = { stopped: confirmStopped(old, childPids, this.terminateWaitMs), exited: waitExited(old, childPids) };
    if (this.closed) return stop;
    if (old) this.trackExiting(old);

    let delay = 0;
    if (unexpected) {
      slot.failures = Date.now() - slot.startedAt < 5000 ? slot.failures + 1 : 1;
      delay = Math.min(30_000, 250 * 2 ** (slot.failures - 1));
      if (!this.healthy) this.rejectQueue(unavailable("File processing is temporarily unavailable. Please try again later.", "PROCESSING_UNAVAILABLE", 30));
    }
    clearTimeout(slot.restartTimer);
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = null;
      if (this.closed || slot.worker) return;
      this.startWorker(slot);
      this.pump();
    }, delay);
    return stop;
  }

  replaceWorker(slot) {
    return this.retire(slot);
  }

  // P28-02: terminate() cannot interrupt native work a worker has started (e.g. a
  // libvips decode), so a stopped worker can stay alive, holding its memory, for
  // seconds after its job was settled (measured: 2.6 s for a 12 MP image). Until it
  // has really exited, no new job is admitted (canStart), for at most queueWaitMs;
  // then a warning is logged and admission resumes, but the worker stays tracked
  // until it exits. Its exit pumps the queue at once, unless the pool is closed.
  trackExiting(worker) {
    const entry = { since: Date.now(), expired: false, timer: null };
    this.exiting.set(worker, entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.closed || !this.exiting.has(worker)) return;
      entry.expired = true;
      this.logger.warn?.({ waitedMs: Date.now() - entry.since },
        "A stopped job worker has still not exited; admitting jobs again although its memory may still be in use");
      this.pump();
    }, this.queueWaitMs);
    entry.timer.unref?.();
    worker.qcExited.then(() => {
      clearTimeout(entry.timer);
      this.exiting.delete(worker);
      if (!this.closed) this.pump();
    });
  }

  // A stopped worker that has not exited yet and is still within its wait.
  waitingForExit() {
    for (const entry of this.exiting.values()) if (!entry.expired) return true;
    return false;
  }

  run(tool, payload, { signal } = {}) {
    if (this.closed) return Promise.reject(unavailable("Server is restarting. Please try again shortly.", "SHUTTING_DOWN", 10));
    if (!this.healthy) {
      return Promise.reject(unavailable("File processing is temporarily unavailable. Please try again later.", "PROCESSING_UNAVAILABLE", 30));
    }
    if (signal?.aborted) return Promise.reject(new AbortedError());
    if (this.queue.length >= this.queueLimit) {
      return Promise.reject(unavailable("QuickConvert is busy right now. Please try again in a few seconds.", "SERVER_BUSY", 10));
    }

    return new Promise((resolve, reject) => {
      const job = { id: this.nextId++, tool, payload, resolve, reject, signal, slot: null, timer: null };
      job.onAbort = () => this.abort(job);
      signal?.addEventListener("abort", job.onAbort, { once: true });
      job.queueTimer = setTimeout(() => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.queueTimeouts = (this.queueTimeouts || 0) + 1;
        this.settle(job, unavailable("QuickConvert is busy right now. Please try again in a minute.", "SERVER_BUSY", 30));
        this.notifyIdle();
      }, this.queueWaitMs);
      this.queue.push(job);
      this.pump();
    });
  }

  // With no job running, memory above the limit can only come from memory the
  // process keeps (allocator retention) or a leak: re-check after stuckAfterMs and
  // report it, so the process can be restarted instead of refusing every job.
  watchIdleMemory() {
    if (!this.onMemoryStuck || this.stuckTimer || this.closed) return;
    if (this.memoryInUse() <= this.memoryLimitBytes) return;
    this.stuckTimer = setTimeout(() => {
      this.stuckTimer = null;
      if (this.closed) return;
      const inUse = this.memoryInUse();
      if (this.activeCount === 0 && inUse > this.memoryLimitBytes) {
        this.logger.error?.({ inUseMb: Math.round(inUse / MB), limitMb: Math.round(this.memoryLimitBytes / MB), source: this.memorySource },
          "Memory stays above the limit with no job running; restarting the process");
        this.onMemoryStuck({ inUseBytes: inUse });
      } else {
        this.watchIdleMemory();
      }
    }, this.stuckAfterMs);
    this.stuckTimer.unref();
  }

  // False while a stopped worker has not exited yet (P28-02, see trackExiting),
  // right after a memory kill (the freed memory is still being returned),
  // and, while another job is running, when memory is already high: starting a
  // job then could push the instance over its RAM before the watchdog reacts.
  // With nothing running, a job is always admitted after the cool-down: on Linux
  // glibc keeps freed memory in the process (RSS stays high, measured in
  // PHASE_2_8_REPORT.md) but the next job reuses it, so waiting for RSS to fall
  // could refuse every job until a restart.
  canStart() {
    if (this.waitingForExit()) return false;
    if (Date.now() < this.watchdogCooldownUntil) return false;
    if (this.activeCount === 0) return true;
    return this.memoryInUse() < this.admitBelowBytes;
  }

  pump() {
    while (this.queue.length) {
      let slot = this.slots.find(candidate => !candidate.job && candidate.worker);
      if (!slot && this.slots.length < this.size) slot = this.spawnSlot();
      if (!slot) break;
      if (!this.canStart()) {
        // Retry shortly; the job's queue-wait timer still bounds how long it waits.
        if (!this.pumpTimer) {
          this.admissionDelays += 1;
          this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this.pump(); }, 100);
        }
        break;
      }

      const job = this.queue.shift();
      clearTimeout(job.queueTimer);
      slot.job = job;
      job.slot = slot;
      job.timer = setTimeout(() => {
        this.logger.warn?.({ tool: job.tool }, "Job timed out; terminating worker");
        // Replace the worker first so pump() never hands the next job to the dying one.
        const stop = this.replaceWorker(slot);
        this.finish(slot, job, withWorkerStop(new HttpError(503, "This file took too long to process. Try a smaller file.", "PROCESSING_TIMEOUT"), stop));
      }, this.timeoutMs);
      slot.worker.postMessage({ id: job.id, tool: job.tool, payload: job.payload });
    }
    this.updateWatchdog();
  }

  updateWatchdog() {
    const busy = this.activeCount > 0;
    if (busy && !this.watchdog) {
      this.watchdog = setInterval(() => this.checkMemory(), this.memoryCheckMs);
      this.watchdog.unref();
    } else if (!busy && this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  async checkMemory() {
    if (this.watchdogBusy) return;
    const rss = this.memoryInUse();
    if (rss <= this.memoryLimitBytes) return;
    // Just after a kill, memory takes a moment to come back; only act again if it
    // is still rising (another running job is growing), not merely slow to fall.
    if (Date.now() < this.watchdogCooldownUntil && rss <= this.lastKillBytes) return;

    this.watchdogBusy = true;
    try {
      const active = this.slots.filter(slot => slot.job && slot.worker);
      if (!active.length) return;
      let victim = active[0];
      if (active.length > 1) {
        const usage = await Promise.all(active.map(async slot => {
          try {
            const stats = await slot.worker.getHeapStatistics();
            return stats.used_heap_size + (stats.external_memory || 0);
          } catch {
            return 0;
          }
        }));
        victim = active[usage.indexOf(Math.max(...usage))];
      }
      const job = victim.job;
      if (!job) return;
      this.memoryKills += 1;
      this.logger.warn?.({ tool: job.tool, rssMb: Math.round(rss / MB), limitMb: Math.round(this.memoryLimitBytes / MB) },
        "Memory limit exceeded; terminating the job using the most memory");
      const stop = this.replaceWorker(victim);
      this.finish(victim, job, withWorkerStop(tooMuchMemory(), stop));
      this.watchdogCooldownUntil = Date.now() + 750; // give the freed memory time to return
      this.lastKillBytes = rss;
    } finally {
      this.watchdogBusy = false;
    }
  }

  abort(job) {
    const index = this.queue.indexOf(job);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.settle(job, new AbortedError());
      this.notifyIdle(); // the pool may now be idle (Stage 4.8)
      return;
    }
    if (job.slot && job.slot.job === job) {
      const slot = job.slot;
      const stop = this.replaceWorker(slot); // stop burning CPU for a client that left
      this.finish(slot, job, withWorkerStop(new AbortedError(), stop));
    }
  }

  finish(slot, job, error, result) {
    if (slot.job !== job) return;
    slot.job = null;
    this.settle(job, error, result);
    this.watchIdleMemory();
    if (slot.worker && this.recycleAboveBytes && process.memoryUsage.rss() > this.recycleAboveBytes) {
      this.recycles += 1;
      this.retire(slot); // deliberate: a fresh worker starts right away
    }
    this.pump();
    this.notifyIdle();
  }

  settle(job, error, result) {
    clearTimeout(job.timer);
    clearTimeout(job.queueTimer);
    job.signal?.removeEventListener("abort", job.onAbort);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  rejectQueue(error) {
    for (const job of this.queue.splice(0)) this.settle(job, error);
    this.notifyIdle();
  }

  notifyIdle() {
    if (this.activeCount || this.queue.length) return;
    this.idleWaiters.splice(0).forEach(resolve => resolve());
  }

  onIdle() {
    if (!this.activeCount && !this.queue.length) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  async close() {
    this.closed = true;
    clearTimeout(this.pumpTimer);
    clearTimeout(this.stuckTimer);
    clearInterval(this.watchdog);
    this.watchdog = null;
    for (const entry of this.exiting.values()) clearTimeout(entry.timer);
    this.rejectQueue(unavailable("Server is restarting. Please try again shortly.", "SHUTTING_DOWN", 10));
    const killed = [];
    await Promise.all(this.slots.map(slot => {
      clearTimeout(slot.restartTimer);
      const worker = slot.worker;
      slot.worker = null;
      for (const pid of slot.children) {
        killEngine(slot, pid);
        killed.push(pid);
      }
      slot.children.clear();
      return worker ? worker.terminate().catch(() => {}) : null;
    }));
    // The engines are this thread's children: wait (bounded) until they are gone.
    await enginesGone(killed, this.terminateWaitMs);
  }
}

let pool = null;

function getPool() {
  if (!pool) {
    const env = require("../config/env");
    pool = new JobPool({
      size: env.jobConcurrency,
      queueLimit: env.JOB_QUEUE_LIMIT,
      queueWaitMs: env.jobQueueWaitMs,
      timeoutMs: env.jobTimeoutMs,
      heapMb: env.jobHeapMb,
      memoryLimitMb: env.jobMemoryLimitMb,
      recycleAboveMb: env.jobRecycleAboveMb
    });
  }
  return pool;
}

function setPool(custom) {
  pool = custom;
}

module.exports = { JobPool, AbortedError, getPool, setPool };
