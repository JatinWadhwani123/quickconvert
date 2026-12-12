// Per-process upload folders and proof of ownership (P28-03, Step 3).
//
// Every server process keeps its temporary files in its own folder,
// uploads/p-<instanceId>/, which holds an ownership record (.owner.json). Another
// process may delete that folder ONLY when the record proves its owner is dead.
// Age, missing heartbeats or a missing record never prove death: anything that
// cannot be proven is kept (and logged by the caller). A dead owner's folder is
// still kept while any native engine it started may be running (engineRecords.js).
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const RECORD = ".owner.json";
const FOLDER_PREFIX = "p-";
const STAGING_PREFIX = ".init-";
const FOLDER_PATTERN = /^p-[0-9a-f]{16}$/;
const STAGING_PATTERN = /^\.init-[0-9a-f]{16}$/;
// Records of native engine processes started by the folder's owner (utils/engineRecords.js).
const ENGINES_DIR = ".engines";
const WINDOWS_QUERY_TIMEOUT_MS = 10_000;
// Windows keeps each process's creation time as a FILETIME (100 ns units since
// 1601, UTC), fixed when the process is created: the same process always reports
// the same integer, and changing the system clock later does not alter it.
const FILETIME_PATTERN = /^\d{15,20}$/;
let ownStartFileTime = null; // this process's own value once known (Windows)

const readText = file => {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
};

// Field 22 of /proc/<pid>/stat: the process start time in clock ticks since boot.
// The process name (field 2) is in parentheses and may itself contain spaces and
// parentheses, so fields are counted from the LAST ")".
function parseStartTicks(statText) {
  if (typeof statText !== "string") return null;
  const end = statText.lastIndexOf(")");
  if (end < 0) return null;
  const fields = statText.slice(end + 1).trim().split(/\s+/); // fields[0] is field 3 (state)
  const value = fields[22 - 3];
  return value && /^\d+$/.test(value) ? value : null;
}

function linuxIdentity(pid = "self") {
  return {
    startTicks: parseStartTicks(readText(`/proc/${pid}/stat`)),
    bootId: (readText("/proc/sys/kernel/random/boot_id") || "").trim() || null,
    pidNs: (() => { try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return null; } })()
  };
}

function ownRecord(instanceId) {
  const record = {
    version: 1,
    instanceId,
    pid: process.pid,
    platform: process.platform,
    hostname: os.hostname(),
    createdAt: Date.now()
  };
  if (process.platform === "linux") Object.assign(record, linuxIdentity("self"));
  if (process.platform === "win32" && ownStartFileTime) record.osStartFileTime = ownStartFileTime;
  return record;
}

// Writes the record through a temporary file and a rename, so a reader never sees
// a half-written record.
function writeRecord(folder, record) {
  const temp = path.join(folder, `${RECORD}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(record));
  // Windows refuses the rename for a moment while another process reads the record.
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(temp, path.join(folder, RECORD));
      return;
    } catch (err) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) {
        try { fs.unlinkSync(temp); } catch { /* best effort */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
  }
}

// Creates uploads/p-<id>/ complete with its record: the folder is built as
// .init-<id>/ and renamed into place, so every p-* folder has a record from the
// moment it exists. A cleaner that finds an .init-* folder keeps it.
function createOwnFolder(base, instanceId = crypto.randomBytes(8).toString("hex")) {
  fs.mkdirSync(base, { recursive: true });
  const staging = path.join(base, STAGING_PREFIX + instanceId);
  const folder = path.join(base, FOLDER_PREFIX + instanceId);
  fs.mkdirSync(staging);
  writeRecord(staging, ownRecord(instanceId));
  fs.renameSync(staging, folder);
  return { folder, instanceId };
}

// Recreates our own folder (and its record) if something removed it.
function ensureOwnFolder(folder, instanceId) {
  if (fs.existsSync(path.join(folder, RECORD))) return;
  fs.mkdirSync(folder, { recursive: true });
  writeRecord(folder, ownRecord(instanceId));
}

function readRecord(folder) {
  const text = readText(path.join(folder, RECORD));
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    const valid = record && record.version === 1 && Number.isInteger(record.pid) && record.pid > 0
      && typeof record.platform === "string" && typeof record.hostname === "string"
      && Number.isFinite(record.createdAt) && typeof record.instanceId === "string";
    return valid ? record : null;
  } catch {
    return null;
  }
}

// "running" | "gone" | "unknown". EPERM means it exists but is not ours to signal.
function pidState(pid) {
  try {
    process.kill(pid, 0);
    return "running";
  } catch (err) {
    if (err.code === "ESRCH") return "gone";
    if (err.code === "EPERM") return "running";
    return "unknown";
  }
}

// Exact creation time (FILETIME integer, as a string) of the process now holding
// `pid` on Windows, or null if it cannot be determined (no such process, access
// denied, timeout, unexpected output). Null always leads to "unknown", never "dead".
function windowsStartFileTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  const script = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`;
  return new Promise(resolve => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: WINDOWS_QUERY_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        const text = String(stdout).trim();
        resolve(FILETIME_PATTERN.test(text) ? text : null);
      });
  });
}

// Windows: adds this process's own exact creation time to its ownership record.
// Until it is there, other processes cannot tell this process from a later holder
// of the same pid, so they keep the folder (UNKNOWN). Never throws.
async function recordOwnStartIdentity(folder, instanceId) {
  if (process.platform !== "win32") return null;
  const value = await windowsStartFileTime(process.pid);
  if (!value) return null;
  ownStartFileTime = value;
  try {
    fs.mkdirSync(folder, { recursive: true });
    writeRecord(folder, ownRecord(instanceId));
  } catch { /* the record stays without it: other processes keep the folder */ }
  return value;
}

// Decides whether the owner of a folder is proven dead.
// Returns { verdict: "dead" | "alive" | "unknown", reason }.
// Only "dead" allows deletion. `probe` is injectable for tests.
async function ownerStatus(record, {
  self = { pid: process.pid, platform: process.platform, hostname: os.hostname(), ...(process.platform === "linux" ? linuxIdentity("self") : {}) },
  ownInstanceId = null,
  probe = { pidState, linuxStartTicks: pid => parseStartTicks(readText(`/proc/${pid}/stat`)), windowsStartFileTime }
} = {}) {
  if (!record) return { verdict: "unknown", reason: "no valid ownership record" };
  if (ownInstanceId && record.instanceId === ownInstanceId) return { verdict: "alive", reason: "our own folder" };
  if (record.platform !== self.platform) return { verdict: "unknown", reason: `created on another platform (${record.platform})` };
  if (record.hostname !== self.hostname) return { verdict: "unknown", reason: "created on another host" };
  if (self.platform === "linux") {
    if (!record.bootId || record.bootId !== self.bootId) return { verdict: "unknown", reason: "created in another Linux boot or system" };
    if (!record.pidNs || record.pidNs !== self.pidNs) return { verdict: "unknown", reason: "created in another pid namespace" };
  }
  // Same pid space from here on.
  if (record.pid === self.pid) return { verdict: "dead", reason: "its pid is now ours" };

  const state = probe.pidState(record.pid);
  if (state === "gone") return { verdict: "dead", reason: "its process no longer exists" };
  if (state !== "running") return { verdict: "unknown", reason: "could not check its process" };

  if (self.platform === "linux") {
    if (!record.startTicks) return { verdict: "unknown", reason: "record has no start identity" };
    const ticks = probe.linuxStartTicks(record.pid);
    if (ticks === null) return { verdict: "unknown", reason: "could not read the process start time" };
    return ticks === record.startTicks
      ? { verdict: "alive", reason: "its process is running" }
      : { verdict: "dead", reason: "its pid now belongs to another process" };
  }
  if (self.platform === "win32") {
    // Exact equality of OS creation times only: no wall clock, age or ordering.
    if (typeof record.osStartFileTime !== "string" || !FILETIME_PATTERN.test(record.osStartFileTime)) {
      return { verdict: "unknown", reason: "record has no exact start identity" };
    }
    const value = await probe.windowsStartFileTime(record.pid);
    if (typeof value !== "string" || !FILETIME_PATTERN.test(value)) return { verdict: "unknown", reason: "could not read the process start time" };
    return value === record.osStartFileTime
      ? { verdict: "alive", reason: "its process is running" }
      : { verdict: "dead", reason: "its pid now belongs to another process" };
  }
  return { verdict: "unknown", reason: "process identity cannot be checked on this platform" };
}

// Worker threads of this process that can write engine records (the job pool's
// workers: utils/engineRecords.js writeAtomic). Each counts from its creation until
// its "exit" event has been delivered to this (main) thread, so a thread that is
// running, or has stopped but whose exit has not been observed yet, still counts.
let recordWriters = 0;
function trackRecordWriter(worker) {
  recordWriters += 1;
  worker.once("exit", () => { recordWriters -= 1; });
}
const activeRecordWriters = () => recordWriters;

// writeAtomic's temporary file: "<record>.json.<8 hex>.tmp". It is renamed into
// place only once fully written, and an engine is started only after its pending
// record's rename succeeded, so a temporary file never stands for an engine.
const RECORD_TEMP_PATTERN = /^[0-9a-z]+-[0-9a-f]{12}\.json\.[0-9a-f]{8}\.tmp$/;

// True when the engine-records folder is empty, or holds nothing but temporary
// files that NO write can still be producing: no record-writing thread of this
// process is alive (the main thread writes synchronously, so not during this hook).
// Any record (*.json, whatever its state), any other entry, or a live writer: false.
function engineRecordsAbandoned(dir) {
  const names = fs.readdirSync(dir);
  if (!names.length) return true;
  if (recordWriters !== 0) return false;
  return names.every(name => RECORD_TEMP_PATTERN.test(name) && fs.lstatSync(path.join(dir, name)).isFile());
}

// Graceful-exit hook (synchronous; runs in process "exit"). Removes our folder only
// when it holds nothing but its record (and an engine-records folder that is empty
// or holds only abandoned temporary files, see engineRecordsAbandoned). If anything
// else is inside (a file, a job folder, an engine record), or anything fails, the
// folder and its record are left intact, so a later cleanup can prove this process
// (and its engines) dead and remove it.
function removeOwnFolderIfEmpty(folder) {
  let entries;
  try {
    entries = fs.readdirSync(folder);
    if (entries.includes(ENGINES_DIR)) {
      if (!engineRecordsAbandoned(path.join(folder, ENGINES_DIR))) return "kept";
      entries = entries.filter(name => name !== ENGINES_DIR);
    }
  } catch {
    return "kept";
  }
  if (entries.length !== 1 || entries[0] !== RECORD) return "kept";
  const record = readText(path.join(folder, RECORD));
  try {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return "removed";
  } catch {
    // Partial removal: make sure whatever is left still carries the record.
    try {
      if (record !== null && fs.existsSync(folder) && !fs.existsSync(path.join(folder, RECORD))) {
        fs.writeFileSync(path.join(folder, RECORD), record);
      }
    } catch { /* nothing more can be done at exit */ }
    return "kept";
  }
}

module.exports = {
  RECORD,
  FOLDER_PATTERN,
  STAGING_PATTERN,
  ENGINES_DIR,
  FILETIME_PATTERN,
  parseStartTicks,
  linuxIdentity,
  createOwnFolder,
  ensureOwnFolder,
  readRecord,
  ownerStatus,
  pidState,
  windowsStartFileTime,
  recordOwnStartIdentity,
  trackRecordWriter,
  activeRecordWriters,
  removeOwnFolderIfEmpty
};
