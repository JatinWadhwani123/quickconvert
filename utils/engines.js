const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { parentPort, isMainThread, workerData } = require("worker_threads");

const env = require("../config/env");
const records = require("./engineRecords");

// Optional native engines. QuickConvert works without them (pure Node fallbacks);
// when they are installed (e.g. in a Docker image) they give higher-fidelity output.

const CANDIDATES = {
  ghostscript: process.platform === "win32" ? ["gswin64c", "gswin32c", "gs"] : ["gs"],
  soffice: process.platform === "win32"
    ? ["soffice", "C:\\Program Files\\LibreOffice\\program\\soffice.exe"]
    : ["soffice", "libreoffice", "/usr/bin/soffice", "/usr/lib/libreoffice/program/soffice"]
};

const cache = {};

function findOnPath(command) {
  if (path.isAbsolute(command)) return fs.existsSync(command) ? command : null;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

function resolveEngine(name) {
  if (name in cache) return cache[name];
  const configured = name === "ghostscript" ? env.GHOSTSCRIPT_PATH : env.SOFFICE_PATH;
  const list = configured ? [configured] : CANDIDATES[name];
  cache[name] = list.map(findOnPath).find(Boolean) || null;
  return cache[name];
}

const POSIX = process.platform !== "win32";
const MAX_BUFFER = 4 * 1024 * 1024;
// After an engine exits normally, how long run() waits for the rest of its process
// group to be gone before it leaves the record in place (the folder is then kept).
const GROUP_EXIT_WAIT_MS = 2000;
const POLL_MS = 50;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The job the worker thread is running (services/worker.js sets it), so each engine
// record names the job folder its engine works in.
let jobContext = { workDir: null };
function setJobContext(context) {
  jobContext = { workDir: context?.workDir ?? null };
}

// Where this process keeps its engine records: given to each worker thread by the
// job pool (uploads/p-<id>/.engines). Without it no engine is started.
const defaultRecordsDir = () => (isMainThread ? null : workerData?.engineRecordsDir ?? null);

// Kills an engine and everything in its process group (POSIX: each engine is its
// own group, so -pid reaches its descendants unless they left the group). On
// Windows, taskkill /T is best effort only: it cannot reach a descendant whose
// parent has already exited, and it is never treated as proof of termination.
function killTree(pid) {
  if (!pid) return;
  if (!POSIX) {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
    } catch {
      // already gone
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

// Same, synchronously: for the process "exit" hook (the 25 s forced exit, fatal errors).
function killTreeSync(pid) {
  if (!pid) return;
  if (!POSIX) {
    try { spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 }); } catch { /* best effort */ }
    return;
  }
  killTree(pid);
}

// For an engine whose own process has already exited (its pid may since belong to
// an unrelated process): only what is left of its process group, never the pid
// itself. POSIX: a group id cannot be reused while any member of the group exists,
// so -pid reaches only the engine's own descendants. Windows: nothing (they cannot
// be verified there; the engine's record keeps its folder, see engineRecords.js).
function killGroup(pid) {
  if (!POSIX || !pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ }
}

// Tells the job pool (main thread) which native processes this worker started, so
// it can kill them if the job times out or is cancelled: terminating a worker
// thread does not stop child processes. "exit" is sent only once the engine's whole
// group is proven gone (POSIX), or its own process has exited (Windows).
function announce(action, pid) {
  if (!isMainThread && parentPort && pid) parentPort.postMessage({ type: "child", action, pid });
}

// After the engine's own process has exited: on POSIX, kill whatever is left in its
// group (a normal exit can leave descendants behind) and wait until the group is
// proven empty; only then is its record removed. Otherwise the record stays, and
// with it the job folder (UNKNOWN/alive). On Windows the record always stays.
async function settleEngine(pid, entry, onSettled) {
  if (!POSIX) {
    records.markExited(entry);
    onSettled?.(pid);
    announce("exit", pid);
    return;
  }
  // The engine's own process has exited (and was reaped): its pid may be reused,
  // so only its group is killed here, never the pid itself.
  if (records.groupState(pid) !== "gone") killGroup(pid);
  const deadline = Date.now() + GROUP_EXIT_WAIT_MS;
  while (records.groupState(pid) !== "gone" && Date.now() < deadline) await sleep(POLL_MS);
  if (records.groupState(pid) === "gone") {
    records.remove(entry);
    onSettled?.(pid);
    announce("exit", pid);
  }
  // Not proven gone: the record stays and the pool keeps tracking the group.
}

// One standalone copy of the chunks (never a slice of Node's shared Buffer pool),
// so it can be transferred to a worker thread instead of copied.
function standalone(chunks) {
  const out = new Uint8Array(new ArrayBuffer(chunks.reduce((sum, chunk) => sum + chunk.length, 0)));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// --- Engines run by the job pool's MAIN thread (P28-06) ---------------------------
//
// A job worker never creates an engine process itself: an engine started in a
// worker thread can outlive a terminated worker untracked (the pool only learned
// its pid from a message sent after spawn(), and a worker stopped in between never
// sent it), and a child of a terminated worker's event loop is never reaped by it.
// So inside a pool worker, run() sends the request over the port the pool gave it
// (workerData.engineHostPort) and awaits the reply; the main thread runs the engine
// with this same run(), tracks its pid from the moment spawn() returns, kills it if
// the job is stopped, and reaps it. Output comes back as transferred ArrayBuffers
// (no second copy); errors keep their message, code, timedOut and stderr.
const hostPort = () => (isMainThread ? null : workerData?.engineHostPort ?? null);
let host = null;

function engineHost() {
  const port = hostPort();
  if (!port) return null;
  if (!host) {
    host = { port, nextId: 1, waiting: new Map() };
    port.on("message", message => {
      if (message?.type !== "engine-result") return;
      const waiter = host.waiting.get(message.id);
      if (!waiter) return;
      host.waiting.delete(message.id);
      if (message.ok) waiter.resolve({ stdout: decode(message.stdout), stderr: decode(message.stderr) });
      else waiter.reject(deserializeEngineError(message.error));
    });
    port.unref(); // the worker's own lifetime is decided by its job port, as before
  }
  return host;
}

const decode = bytes => (bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString() : "");

const ERROR_FIELDS = ["code", "timedOut", "stderr", "errno", "syscall", "path"];
function serializeEngineError(err) {
  const data = { message: err?.message ?? String(err) };
  for (const key of ERROR_FIELDS) if (err?.[key] !== undefined) data[key] = err[key];
  if (err?.cause) data.cause = { message: err.cause.message, code: err.cause.code };
  return data;
}
function deserializeEngineError(data) {
  const error = new Error(data?.message);
  for (const key of ERROR_FIELDS) if (data?.[key] !== undefined) error[key] = data[key];
  if (data?.cause) error.cause = Object.assign(new Error(data.cause.message), data.cause.code ? { code: data.cause.code } : {});
  return error;
}

function runViaHost(state, file, args, { timeoutMs, cwd, env: extraEnv, workDir = jobContext.workDir } = {}) {
  return new Promise((resolve, reject) => {
    const id = state.nextId++;
    state.waiting.set(id, { resolve, reject });
    try {
      state.port.postMessage({ type: "engine-run", id, file, args, options: { timeoutMs, cwd, env: extraEnv, workDir } });
    } catch (err) {
      state.waiting.delete(id);
      reject(err);
    }
  });
}

// Runs a native engine. Before it starts, a record is persisted in the owner's
// folder; if that fails the engine is NOT started (the error has code
// ENGINE_RECORD_FAILED and the callers fall back to their pure-Node path).
// Inside a job-pool worker the main thread runs it (see above).
function run(file, args, options = {}) {
  const state = engineHost();
  return state ? runViaHost(state, file, args, options) : runHere(file, args, options);
}

// Runs the engine in this thread. Options used only by the job pool's main thread:
//   onSpawn(pid)   right after spawn() returns, before anything else: track it;
//   onExit(pid)    its own process has exited (and was reaped): its pid may be reused;
//   onSettled(pid) the engine is finished (POSIX: its whole group is proven gone);
//   rawOutput      resolve stdout/stderr as standalone Uint8Arrays, for transfer.
function runHere(file, args, {
  timeoutMs, cwd, env: extraEnv, recordsDir = defaultRecordsDir(), workDir = jobContext.workDir,
  onSpawn, onExit, onSettled, rawOutput = false
} = {}) {
  return new Promise((resolve, reject) => {
    let entry;
    try {
      entry = records.writePending(recordsDir, { engine: path.basename(file), workDir: workDir ? path.basename(workDir) : null });
    } catch (cause) {
      const error = new Error("Engine not started: its process record could not be written");
      error.code = "ENGINE_RECORD_FAILED";
      error.cause = cause;
      return reject(error);
    }

    let child;
    try {
      // spawn (not execFile, which ignores `detached`): on POSIX the engine starts a
      // new session and process group (pgid = its pid) before it runs.
      child = spawn(file, args, {
        cwd,
        env: { ...process.env, ...extraEnv },
        windowsHide: true,
        detached: POSIX,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      records.remove(entry); // no process was created
      return reject(err);
    }

    let done = false;
    let exited = false; // its own process has exited: from then on, only its group may be killed
    const stop = () => (exited ? killGroup(child.pid) : killTree(child.pid));
    let timedOut = false;
    let overflow = false;
    const output = { stdout: [], stderr: [], bytes: 0 };
    const finish = async (spawnError, code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid) await settleEngine(child.pid, entry, onSettled);
      else records.remove(entry); // the process was never created (e.g. ENOENT)
      if (spawnError || timedOut || overflow || code !== 0 || signal) {
        const error = spawnError || new Error(timedOut ? "Engine timed out" : overflow ? "Engine output too large" : `Engine exited with ${signal || code}`);
        error.timedOut = timedOut;
        error.stderr = Buffer.concat(output.stderr).toString().slice(-2000);
        return reject(error);
      }
      if (rawOutput) return resolve({ stdout: standalone(output.stdout), stderr: standalone(output.stderr) });
      resolve({ stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() });
    };

    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs) : null;

    if (child.pid) {
      const pid = child.pid;
      onSpawn?.(pid); // tracked before anything else can happen
      // Synchronous with the reaping: Node emits "exit" in the same callback that
      // reaps the process and closes its handle, so nothing else runs in between.
      child.once("exit", () => { exited = true; onExit?.(pid); });
      records.markRunning(entry, pid); // on failure the pending record stays: kept
      announce("start", pid);
    }
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", chunk => {
        output.bytes += chunk.length;
        if (output.bytes > MAX_BUFFER) {
          if (!overflow) stop();
          overflow = true;
          return;
        }
        output[stream].push(chunk);
      });
    }
    child.once("error", err => finish(err));
    child.once("close", (code, signal) => finish(null, code, signal));
  });
}

module.exports = {
  ghostscriptPath: () => resolveEngine("ghostscript"),
  sofficePath: () => resolveEngine("soffice"),
  run,
  killTree,
  killTreeSync,
  killGroup,
  serializeEngineError,
  setJobContext
};
