// Records of native engine processes (Ghostscript, LibreOffice) on disk (P28-03, Step 3).
//
// A native engine can outlive the server that started it (measured: on Linux every
// process of a crashed server's engine keeps running; on Windows grandchildren
// escape Node's kill-on-close job). It may keep writing into its job folder, so a
// folder must never be deleted just because its server process is dead.
//
// Before an engine is started, a record is written into the owner's folder
// (uploads/p-<id>/.engines/<name>.json). It is removed only once every process of
// the engine is proven gone:
//   * Linux: each engine runs in its own process group (spawn with detached: true,
//     so pgid = pid), and "no process has that group id" (kill(-pgid, 0) -> ESRCH)
//     is the proof. A descendant that deliberately creates a new session or process
//     group escapes this check: it is NOT covered (no record can see it).
//   * Windows: descendants cannot be verified without native code (see
//     PHASE_2_8_REPORT.md), so Windows records are NEVER removed automatically;
//     the folder is kept and must be removed by hand.
// Anything ambiguous (a record still pending, unreadable, from another host, boot,
// pid namespace or platform, a group that cannot be checked) means UNKNOWN: keep.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const { linuxIdentity, ENGINES_DIR } = require("./uploadOwner");

const STATES = new Set(["pending", "running", "exited-unverified"]);
const WINDOWS_REASON = "records a native engine (Ghostscript/LibreOffice) process; on Windows its descendant processes cannot be verified as finished, so the folder is kept: remove it by hand once no engine process uses it";

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Writes JSON through a flushed temporary file and a rename: a reader (or a crash)
// never leaves a half-written record. Temporary files are never read as records.
function writeAtomic(file, value) {
  const temp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx");
  try {
    fs.writeSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Windows refuses the rename for a moment while another process reads the target.
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (err) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) {
        try { fs.unlinkSync(temp); } catch { /* best effort */ }
        throw err;
      }
      sleepSync(20 * attempt);
    }
  }
}

function hostIdentity() {
  return {
    platform: process.platform,
    hostname: os.hostname(),
    ...(process.platform === "linux" ? (({ bootId, pidNs }) => ({ bootId, pidNs }))(linuxIdentity("self")) : {})
  };
}

// Written BEFORE the engine is started. Throws if it cannot be persisted; the
// caller must then not start the engine.
function writePending(dir, { engine, workDir }) {
  if (!dir) throw new Error("No folder for engine records");
  fs.mkdirSync(dir, { recursive: true });
  const record = { version: 1, state: "pending", engine, workDir, createdAt: Date.now(), ...hostIdentity() };
  const file = path.join(dir, `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}.json`);
  writeAtomic(file, record);
  return { file, record };
}

// Adds the started process's identity. If this fails the pending record stays,
// which every reader treats as UNKNOWN (kept).
function markRunning(entry, pid) {
  const record = { ...entry.record, state: "running", pid, pgid: process.platform === "win32" ? null : pid };
  if (process.platform === "linux") record.startTicks = linuxIdentity(pid).startTicks;
  try {
    writeAtomic(entry.file, record);
    entry.record = record;
    return true;
  } catch {
    return false;
  }
}

// Windows: the engine's own process has exited, but its descendants cannot be
// verified, so the record stays (and keeps its folder).
function markExited(entry) {
  const record = { ...entry.record, state: "exited-unverified", exitedAt: Date.now() };
  try {
    writeAtomic(entry.file, record);
    entry.record = record;
    return true;
  } catch {
    return false;
  }
}

// Only after every process of the engine is proven gone (or none was created).
function remove(entryOrFile) {
  const file = typeof entryOrFile === "string" ? entryOrFile : entryOrFile.file;
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    return err.code === "ENOENT";
  }
}

function read(file) {
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const valid = record && record.version === 1 && STATES.has(record.state)
      && typeof record.platform === "string" && typeof record.hostname === "string";
    return valid ? record : null;
  } catch {
    return null;
  }
}

// { records: [{ name, file, record|null }], error } for a records folder. A missing
// folder is an empty list; any other error is reported (callers treat it as UNKNOWN).
function list(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return err.code === "ENOENT" ? { records: [], error: null } : { records: [], error: err };
  }
  const records = names
    .filter(name => name.endsWith(".json")) // *.tmp: never renamed into place, so no engine was started from it
    .map(name => ({ name, file: path.join(dir, name), record: read(path.join(dir, name)) }));
  return { records, error: null };
}

// "running" | "gone" | "unknown" for an engine's process group (Linux/POSIX: no
// process has this group id any more), or on Windows for the engine's own pid only
// (which says nothing about its descendants). EPERM: exists but not ours -> running.
function groupState(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return "running";
  } catch (err) {
    if (err.code === "ESRCH") return "gone";
    if (err.code === "EPERM") return "running";
    return "unknown";
  }
}

// { verdict: "finished" | "alive" | "unknown", reason } for one record. Only
// "finished" allows its record (and folder) to be removed.
function engineStatus(record, { self = hostIdentity(), probe = { groupState } } = {}) {
  if (!record) return { verdict: "unknown", reason: "an engine record cannot be read" };
  if (record.platform !== self.platform) return { verdict: "unknown", reason: `an engine record from another platform (${record.platform})` };
  if (record.hostname !== self.hostname) return { verdict: "unknown", reason: "an engine record from another host" };
  if (self.platform === "win32") return { verdict: "unknown", reason: WINDOWS_REASON };
  if (self.platform !== "linux") return { verdict: "unknown", reason: "engine processes cannot be verified on this platform" };
  if (!record.bootId || record.bootId !== self.bootId) return { verdict: "unknown", reason: "an engine record from another Linux boot or system" };
  if (!record.pidNs || record.pidNs !== self.pidNs) return { verdict: "unknown", reason: "an engine record from another pid namespace" };
  if (record.state === "pending" || !Number.isInteger(record.pgid)) {
    return { verdict: "unknown", reason: "an engine was being started and its process id was never recorded" };
  }
  const state = probe.groupState(record.pgid);
  if (state === "gone") return { verdict: "finished", reason: "no process of its group is running" };
  // A group id reused by an unrelated group also lands here: kept, never deleted.
  if (state === "running") return { verdict: "alive", reason: "a process of its engine's process group is still running" };
  return { verdict: "unknown", reason: "its engine's process group could not be checked" };
}

// Status of every engine record in an owner folder: "finished" only when the folder
// has no records, or every record is proven finished.
function folderStatus(ownerFolder, options) {
  const { records, error } = list(path.join(ownerFolder, ENGINES_DIR));
  if (error) return { verdict: "unknown", reason: "its engine records cannot be listed", unfinished: 1 };
  const open = records.map(({ record }) => engineStatus(record, options)).filter(status => status.verdict !== "finished");
  if (!open.length) return { verdict: "finished", reason: null, unfinished: 0 };
  // Any UNKNOWN record makes the whole folder unknown; otherwise something is alive.
  const first = open.find(status => status.verdict === "unknown") || open[0];
  return { verdict: first.verdict, reason: first.reason, unfinished: open.length };
}

module.exports = {
  ENGINES_DIR,
  WINDOWS_REASON,
  writeAtomic,
  writePending,
  markRunning,
  markExited,
  remove,
  read,
  list,
  groupState,
  engineStatus,
  folderStatus,
  hostIdentity
};
