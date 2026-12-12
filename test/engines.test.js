// Step 3 (P28-03): native engine processes (Ghostscript, LibreOffice) and the
// folders they work in. A folder is never deleted while a process of its engine may
// still be writing: on Linux the engine's whole process group must be proven gone;
// on Windows, where descendants cannot be verified, a folder with an engine record
// is never removed automatically.
//
// Test labels:
//   [genuine]   real OS processes, real process groups, real kills (a stand-in
//               engine: a shell/cmd wrapper and a Node grandchild that writes into the
//               job folder). They prove how OUR code handles real processes, NOT how
//               the real Ghostscript or LibreOffice binaries behave (that must be
//               verified separately before those engines are enabled in production).
//   [simulated] injected answers, crafted records or injected failures.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fork, spawn, execFileSync } = require("child_process");

const helpers = require("./helpers");
const { uploadRoot, uploadsBase } = require("../middleware/upload");
const engines = require("../utils/engines");
const records = require("../utils/engineRecords");
const owner = require("../utils/uploadOwner");
const { cleanupUploads, removeDeadRemains } = require("../utils/fileCleanup");
const svc = require("../services/fileToolsService");
const jobPool = require("../services/jobPool");

const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";
const FAKE = path.join(__dirname, "workers", "fakeEngine.js");
const CHILD = path.join(__dirname, "workers", "uploadOwnerChild.js");
const LIFECYCLE_WORKER = path.join(__dirname, "workers", "lifecycle.js");
const MISBEHAVE_WORKER = path.join(__dirname, "workers", "misbehave.js");
const quiet = { warn() {}, error() {}, info() {} };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = p => fs.existsSync(p);
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const tempDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const removeDir = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const lines = file => (exists(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } };

async function waitFor(condition, timeoutMs = 20_000, what = "condition") {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function captureLogger() {
  const entries = [];
  const push = level => (fields, message) => entries.push({ level, fields, message });
  return { entries, logger: { warn: push("warn"), error: push("error"), info: push("info") } };
}

// The stand-in engine: a non-Node middle process (sh on Linux, cmd.exe on Windows,
// as soffice starts soffice.bin) that starts a Node grandchild writing into the job
// folder, then stays alive for QC_FAKE_ENGINE_S seconds. The job folder is taken
// from Ghostscript's -sOutputFile argument (Linux) or the first argument (Windows).
function makeWrapper(dir) {
  if (isWindows) {
    const file = path.join(dir, "engine.cmd");
    fs.writeFileSync(file, [
      "@echo off",
      'start "" /b "%QC_FAKE_NODE%" "%QC_FAKE_SCRIPT%" "%~1" "%QC_FAKE_REPORT%" %QC_FAKE_GRAND_MS% grand',
      'echo {"started":true}> "%QC_FAKE_REPORT%\\engine.json"',
      "ping -n %QC_FAKE_ENGINE_S% 127.0.0.1 >nul",
      "exit /b 0",
      ""
    ].join("\r\n"));
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", file, "{jobDir}"], script: file };
  }
  const file = path.join(dir, "engine.sh");
  fs.writeFileSync(file, [
    "#!/bin/sh",
    'out=""',
    'for a in "$@"; do case "$a" in -sOutputFile=*) out="${a#-sOutputFile=}";; esac; last="$a"; done',
    // Like Ghostscript, a clean exit leaves an output file (here: a copy of the input).
    '[ -f "$last" ] && cp "$last" "$out"',
    // The grandchild does not hold the engine's output pipes, so the engine's own
    // exit is seen at once (and anything left in its group is then found and killed).
    '"$QC_FAKE_NODE" "$QC_FAKE_SCRIPT" "$(dirname "$out")" "$QC_FAKE_REPORT" "$QC_FAKE_GRAND_MS" grand >/dev/null 2>&1 </dev/null &',
    'echo "{\\"pid\\":$$}" > "$QC_FAKE_REPORT/engine.json"',
    'sleep "$QC_FAKE_ENGINE_S"',
    ""
  ].join("\n"), { mode: 0o755 });
  return { file, args: ["-sOutputFile={jobDir}/out.pdf"], script: file };
}

const fakeEnv = (report, { grandMs, engineS }) => ({
  QC_FAKE_NODE: process.execPath,
  QC_FAKE_SCRIPT: FAKE,
  QC_FAKE_REPORT: report,
  QC_FAKE_GRAND_MS: String(grandMs),
  QC_FAKE_ENGINE_S: String(engineS)
});

function startChild(args, env = {}) {
  const child = fork(CHILD, args, { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, ...env } });
  let nextId = 1;
  const pending = new Map();
  child.on("message", message => {
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  });
  const ready = new Promise((resolve, reject) => {
    child.once("message", message => (message.ready ? resolve(message) : reject(new Error("unexpected"))));
    child.once("exit", code => reject(new Error(`child exited early (${code})`)));
  });
  const ask = message => new Promise(resolve => { const id = nextId++; pending.set(id, resolve); child.send({ id, ...message }); });
  const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, ready, ask, exited };
}

// A folder of a QuickConvert process that is proven dead (its pid has exited), with
// the given engine records inside.
async function craftDeadOwnerFolder(engineRecordsList, files = ["work.bin"]) {
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise(resolve => gone.on("exit", resolve));
  const id = crypto.randomBytes(8).toString("hex");
  const folder = path.join(uploadsBase, `p-${id}`);
  fs.mkdirSync(path.join(folder, ".engines"), { recursive: true });
  const own = JSON.parse(fs.readFileSync(path.join(uploadRoot, owner.RECORD), "utf8"));
  fs.writeFileSync(path.join(folder, owner.RECORD), JSON.stringify({
    version: 1, instanceId: id, pid: gone.pid, platform: process.platform, hostname: os.hostname(), createdAt: Date.now(),
    ...(isLinux ? { bootId: own.bootId, pidNs: own.pidNs, startTicks: "1" } : {}),
    ...(isWindows ? { osStartFileTime: "116444736000000000" } : {})
  }));
  engineRecordsList.forEach((record, i) => fs.writeFileSync(path.join(folder, ".engines", `r${i}.json`), JSON.stringify(record)));
  for (const name of files) fs.writeFileSync(path.join(folder, name), "x");
  return folder;
}

const hostFields = () => records.hostIdentity();

let base;
let close;
let realPool;
before(async () => {
  ({ base, close } = await helpers.startServer());
  realPool = jobPool.getPool();
});
after(async () => {
  jobPool.setPool(realPool);
  await close();
  await realPool.close();
});

describe("[simulated] engine record verdicts", () => {
  const linuxSelf = { platform: "linux", hostname: "h", bootId: "b1", pidNs: "pid:[1]" };
  const rec = extra => ({ version: 1, state: "running", engine: "gs", workDir: "job-x", platform: "linux", hostname: "h", bootId: "b1", pidNs: "pid:[1]", pid: 77, pgid: 77, ...extra });
  const verdict = (record, self = linuxSelf, state = "gone") => records.engineStatus(record, { self, probe: { groupState: () => state } }).verdict;

  it("Linux: only a proven-empty process group is finished; running, EPERM-like or unreadable is not", () => {
    assert.equal(verdict(rec(), linuxSelf, "gone"), "finished");
    assert.equal(verdict(rec(), linuxSelf, "running"), "alive", "includes a group id reused by an unrelated group");
    assert.equal(verdict(rec(), linuxSelf, "unknown"), "unknown");
  });

  it("a pending record (crash before the pid was recorded) is unknown, never finished", () => {
    assert.equal(verdict(rec({ state: "pending", pid: undefined, pgid: undefined }), linuxSelf, "gone"), "unknown");
    assert.equal(verdict(rec({ pgid: undefined }), linuxSelf, "gone"), "unknown");
  });

  it("another platform, host, boot or pid namespace, or an unreadable record -> unknown", () => {
    assert.equal(verdict(rec({ platform: "win32" })), "unknown");
    assert.equal(verdict(rec({ hostname: "other" })), "unknown");
    assert.equal(verdict(rec({ bootId: "b0" })), "unknown");
    assert.equal(verdict(rec({ pidNs: "pid:[2]" })), "unknown");
    assert.equal(verdict(null), "unknown");
  });

  it("Windows: any engine record is unknown (descendants cannot be verified), whatever its state", () => {
    const winSelf = { platform: "win32", hostname: "h" };
    for (const state of ["pending", "running", "exited-unverified"]) {
      const status = records.engineStatus(rec({ platform: "win32", state }), { self: winSelf, probe: { groupState: () => "gone" } });
      assert.equal(status.verdict, "unknown");
      assert.match(status.reason, /remove it by hand/);
    }
  });
});

describe("[genuine] an engine is never started without its record", () => {
  it("record cannot be persisted -> ENGINE_RECORD_FAILED and no engine process is created", async () => {
    const report = tempDir("qc-eng-");
    const work = tempDir("qc-eng-");
    try {
      const wrapper = makeWrapper(report);
      const blocked = path.join(report, "not-a-folder");
      fs.writeFileSync(blocked, "x"); // mkdir of the records folder fails
      for (const recordsDir of [blocked, null]) {
        const err = await engines.run(wrapper.file, wrapper.args.map(a => a.replace("{jobDir}", work)),
          { recordsDir, workDir: work, env: fakeEnv(report, { grandMs: 3000, engineS: 1 }) }).catch(e => e);
        assert.equal(err.code, "ENGINE_RECORD_FAILED");
      }
      await sleep(1500);
      assert.ok(!exists(path.join(report, "engine.json")), "the engine never ran");
      assert.ok(!exists(path.join(report, "grand.json")));
    } finally {
      removeDir(report);
      removeDir(work);
    }
  });

  it("Compress PDF keeps its pure-Node path when the record cannot be written (engine configured, never spawned)", async () => {
    const dir = tempDir("qc-eng-");
    try {
      const wrapper = makeWrapper(dir);
      const script = path.join(dir, "fallback.js");
      fs.writeFileSync(script, `
        // Patched before anything loads utils/engines.js, so every engine spawn is seen.
        const cp = require("child_process");
        const original = cp.spawn;
        const spawned = [];
        cp.spawn = (file, ...rest) => { spawned.push(file); return original(file, ...rest); };
        const helpers = require(${JSON.stringify(path.join(__dirname, "helpers"))});
        const fs = require("fs"); const path = require("path");
        const pdf = require(${JSON.stringify(path.join(__dirname, "..", "services", "processors", "pdf"))});
        (async () => {
          const input = path.join(${JSON.stringify(dir)}, "in.pdf");
          fs.writeFileSync(input, await helpers.fixtures.textPdf(2));
          // Main thread: no records folder is configured, so the record cannot be written.
          const result = await pdf.compressPdf({ inputs: [{ path: input, originalName: "in.pdf", size: fs.statSync(input).size }], options: { level: "recommended" }, workDir: ${JSON.stringify(dir)} });
          console.log(JSON.stringify({ output: fs.existsSync(result.path) && fs.readFileSync(result.path).subarray(0, 5).toString(), engineSpawns: spawned.filter(f => f === process.env.GHOSTSCRIPT_PATH).length }));
          process.exit(0);
        })().catch(err => { console.error(err); process.exit(1); });`);
      const out = execFileSync(process.execPath, [script], {
        env: { ...process.env, ...fakeEnv(dir, { grandMs: 3000, engineS: 1 }), GHOSTSCRIPT_PATH: isWindows ? process.execPath : wrapper.file },
        encoding: "utf8", timeout: 60_000
      });
      const result = JSON.parse(out.trim().split("\n").pop());
      assert.equal(result.output, "%PDF-", "the pure-Node path produced a PDF");
      assert.equal(result.engineSpawns, 0, "the configured engine was never started");
      assert.ok(!exists(path.join(dir, "engine.json")));
    } finally {
      removeDir(dir);
    }
  });
});

describe("[genuine Linux] each engine runs in its own process group, verified before its record goes", { skip: !isLinux }, () => {
  it("own group and session; a normal exit that leaves a descendant: the group is killed and proven empty, then the record is removed", async () => {
    const report = tempDir("qc-eng-");
    const work = tempDir("qc-eng-");
    const recs = tempDir("qc-eng-");
    try {
      const wrapper = makeWrapper(report);
      const running = engines.run(wrapper.file, wrapper.args.map(a => a.replace("{jobDir}", work)),
        { recordsDir: recs, workDir: work, env: fakeEnv(report, { grandMs: 15_000, engineS: 1 }) });
      await waitFor(() => exists(path.join(report, "grand.json")) && exists(path.join(report, "engine.json")), 10_000, "engine start");
      const { pid: enginePid } = readJson(path.join(report, "engine.json"));
      const grand = readJson(path.join(report, "grand.json"));
      const [during] = records.list(recs).records;
      assert.equal(during.record.state, "running");
      assert.equal(during.record.pgid, enginePid, "the record names the engine's group");
      assert.equal(during.record.workDir, path.basename(work));
      assert.equal(grand.pgid, enginePid, "the descendant is in the engine's group");
      assert.equal(grand.sid, enginePid, "the engine leads its own session");
      const ownSid = Number(fs.readFileSync("/proc/self/stat", "utf8").split(")").pop().trim().split(" ")[3]);
      assert.notEqual(grand.sid, ownSid, "not in the server's session");
      await running; // the engine exits after 1 s, leaving the descendant
      assert.equal(records.groupState(enginePid), "gone", "nothing of the group survives");
      assert.ok(!pidAlive(grand.pid), "the descendant was killed");
      assert.deepEqual(records.list(recs).records, [], "record removed only after the proof");
    } finally {
      [report, work, recs].forEach(removeDir);
    }
  });

  it("engine timeout: the whole group is killed and proven gone before the record is removed", async () => {
    const report = tempDir("qc-eng-");
    const work = tempDir("qc-eng-");
    const recs = tempDir("qc-eng-");
    try {
      const wrapper = makeWrapper(report);
      const err = await engines.run(wrapper.file, wrapper.args.map(a => a.replace("{jobDir}", work)),
        { timeoutMs: 1500, recordsDir: recs, workDir: work, env: fakeEnv(report, { grandMs: 15_000, engineS: 15 }) }).catch(e => e);
      assert.equal(err.timedOut, true);
      const { pid: enginePid } = readJson(path.join(report, "engine.json"));
      assert.equal(records.groupState(enginePid), "gone");
      assert.ok(!pidAlive(readJson(path.join(report, "grand.json")).pid));
      assert.deepEqual(records.list(recs).records, []);
    } finally {
      [report, work, recs].forEach(removeDir);
    }
  });

  it("a dead owner's folder whose engine group id is held by a live group (alive or reused) is kept until that group is gone", async () => {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    await waitFor(() => records.groupState(holder.pid) === "running", 5000, "holder group");
    const folder = await craftDeadOwnerFolder([{ version: 1, state: "running", engine: "gs", workDir: "job-x", pid: holder.pid, pgid: holder.pid, ...hostFields() }]);
    try {
      const { logger, entries } = captureLogger();
      await cleanupUploads({ logger });
      await cleanupUploads({ logger });
      assert.ok(exists(path.join(folder, "work.bin")), "kept while the group exists");
      assert.ok(entries.some(e => e.fields?.item === path.basename(folder) && /still running/.test(e.fields.reason)));
      process.kill(-holder.pid, "SIGKILL");
      await waitFor(() => records.groupState(holder.pid) === "gone", 10_000, "holder exit");
      await cleanupUploads({ logger });
      assert.ok(!exists(folder), "removed once the group is proven gone");
    } finally {
      try { process.kill(-holder.pid, "SIGKILL"); } catch { /* gone */ }
      removeDir(folder);
    }
  });
});

describe("[genuine] a crash between writing the pending record and recording the pid", () => {
  it("the dead owner's folder is kept (never treated as finished) and logged, cleanup after cleanup", async () => {
    const folder = await craftDeadOwnerFolder([{ version: 1, state: "pending", engine: "gs", workDir: "job-x", createdAt: 1, ...hostFields() }]);
    try {
      const { logger, entries } = captureLogger();
      for (let i = 0; i < 3; i += 1) await cleanupUploads({ logger, olderThanMs: 0 });
      assert.ok(exists(path.join(folder, "work.bin")) && exists(path.join(folder, ".engines", "r0.json")));
      const entry = entries.find(e => e.fields?.item === path.basename(folder));
      assert.ok(entry, "logged");
      assert.match(entry.fields.reason, isWindows ? /remove it by hand/ : /never recorded/);
      assert.match(entry.message, /remove it by hand/);
    } finally {
      removeDir(folder); // manual cleanup, as the log asks
    }
  });
});

describe("[genuine] the server is killed while its engine's descendant keeps writing into the job folder", () => {
  it(isWindows
    ? "Windows: the direct child dies, the descendant survives and keeps writing; the folder is kept, even after it exits (manual cleanup)"
    : "Linux: the engine group survives SIGKILL; the folder is kept while it runs, writes never fail, then removed once the group is gone",
  async () => {
    const report = tempDir("qc-eng-");
    const wrapper = makeWrapper(report);
    const c = startChild(["engine", wrapper.file, JSON.stringify(wrapper.args)], fakeEnv(report, { grandMs: 5000, engineS: 7 }));
    const info = await c.ready.catch(err => { removeDir(report); throw err; });
    const writes = path.join(info.jobDir, "grand.writes");
    try {
      await waitFor(() => exists(path.join(report, "grand.json")) && lines(writes) >= 2, 15_000, "descendant writing");
      const [entry] = records.list(path.join(info.folder, ".engines")).records;
      assert.equal(entry.record.state, "running", "the engine's identity was recorded before it could write");
      assert.equal(entry.record.workDir, path.basename(info.jobDir));
      const grandPid = readJson(path.join(report, "grand.json")).pid;

      c.child.kill("SIGKILL"); // forced termination: no exit hook, no cleanup
      await c.exited;
      await sleep(300);
      if (isWindows) {
        assert.ok(!pidAlive(entry.record.pid), "Node's kill-on-close job ended the direct child (cmd.exe)");
      }
      assert.ok(pidAlive(grandPid), "the descendant outlived the server");

      const { logger, entries } = captureLogger();
      const before = lines(writes);
      await cleanupUploads({ logger });
      assert.ok(exists(info.jobDir), "the job folder is kept while the engine may write");
      const kept = entries.find(e => e.fields?.item === path.basename(info.folder));
      assert.ok(kept, "the kept folder is logged");
      assert.match(kept.fields.reason, isWindows ? /remove it by hand/ : /still running/);
      await sleep(800);
      assert.ok(lines(writes) > before, "the descendant keeps writing into the existing folder");

      if (isLinux) {
        await waitFor(() => records.groupState(entry.record.pgid) === "gone", 20_000, "engine group exit");
      }
      await waitFor(() => exists(path.join(report, "grand.done.json")), 20_000, "descendant end");
      assert.deepEqual(readJson(path.join(report, "grand.done.json")).errors, [], "no write ever failed (no deleted folder)");

      await cleanupUploads({ logger });
      if (isLinux) {
        assert.ok(!exists(info.folder), "removed once the dead owner's engine group is proven gone");
      } else {
        assert.ok(exists(info.jobDir) && exists(entry.file), "Windows: never removed automatically, even after the descendant exited");
        removeDir(info.folder); // the manual cleanup the log asks for
      }
    } finally {
      if (!(await Promise.race([c.exited.then(() => true), sleep(10).then(() => false)]))) c.child.kill("SIGKILL");
      removeDir(info.folder);
      removeDir(report);
    }
  });

  it("[genuine Linux] end to end: real Compress PDF route and worker with a stand-in Ghostscript; server SIGKILLed mid-job", { skip: !isLinux }, async () => {
    const report = tempDir("qc-eng-");
    const wrapper = makeWrapper(report);
    const c = startChild(["realserver"], { ...fakeEnv(report, { grandMs: 5000, engineS: 7 }), GHOSTSCRIPT_PATH: wrapper.file });
    const info = await c.ready;
    try {
      const request = helpers.upload(info.base, "/compress-pdf-file", [{ data: await helpers.fixtures.textPdf(1), type: helpers.MIME.pdf, name: "a.pdf" }], { level: "recommended" }).catch(() => null);
      await waitFor(() => exists(path.join(report, "grand.json")), 30_000, "engine start through the real route");
      const [entry] = records.list(path.join(info.folder, ".engines")).records;
      assert.equal(entry.record.state, "running");
      assert.match(entry.record.workDir, /^job-/, "the worker recorded the job folder");
      const jobDir = path.join(info.folder, entry.record.workDir);
      assert.ok(exists(jobDir));

      c.child.kill("SIGKILL");
      await c.exited;
      await request;
      const writes = path.join(jobDir, "grand.writes");
      const before = lines(writes);
      await cleanupUploads({ logger: quiet });
      assert.ok(exists(jobDir), "kept while the engine group runs");
      await sleep(800);
      assert.ok(lines(writes) > before, "still writing");
      await waitFor(() => records.groupState(entry.record.pgid) === "gone", 20_000, "engine group exit");
      assert.deepEqual(readJson(path.join(report, "grand.done.json")).errors, []);
      await cleanupUploads({ logger: quiet });
      assert.ok(!exists(info.folder));
    } finally {
      removeDir(info.folder);
      removeDir(report);
    }
  });

  it("[genuine Linux] end to end, normal completion: the leftover descendant is killed, the record removed and the job folder cleaned", { skip: !isLinux }, async () => {
    const report = tempDir("qc-eng-");
    const wrapper = makeWrapper(report);
    const c = startChild(["realserver"], { ...fakeEnv(report, { grandMs: 15_000, engineS: 1 }), GHOSTSCRIPT_PATH: wrapper.file });
    const info = await c.ready;
    try {
      const res = await helpers.upload(info.base, "/compress-pdf-file", [{ data: await helpers.fixtures.textPdf(1), type: helpers.MIME.pdf, name: "a.pdf" }], { level: "recommended" });
      assert.equal(res.status, 200, "the stand-in produced nothing, so the pure-Node result is returned");
      const grand = readJson(path.join(report, "grand.json"));
      assert.ok(!pidAlive(grand.pid), "the descendant left behind was killed with its group");
      const listed = await c.ask({ list: true });
      assert.deepEqual(listed.entries, [], "job folder cleaned and no engine record left");
    } finally {
      c.child.send({ exit: true });
      await c.exited;
      removeDir(info.folder);
      removeDir(report);
    }
  });
});

describe("[genuine Windows] an engine that exits normally keeps its record (descendants unverifiable)", { skip: !isWindows }, () => {
  it("the record stays (state exited-unverified) and reads as unknown with a manual-cleanup reason", async () => {
    const report = tempDir("qc-eng-");
    const work = tempDir("qc-eng-");
    const recs = tempDir("qc-eng-");
    try {
      const wrapper = makeWrapper(report);
      await engines.run(wrapper.file, wrapper.args.map(a => a.replace("{jobDir}", work)),
        { recordsDir: recs, workDir: work, env: fakeEnv(report, { grandMs: 1500, engineS: 1 }) });
      const [entry] = records.list(recs).records;
      assert.ok(entry, "never removed automatically on Windows");
      assert.equal(entry.record.state, "exited-unverified");
      const status = records.engineStatus(entry.record);
      assert.equal(status.verdict, "unknown");
      assert.match(status.reason, /remove it by hand/);
    } finally {
      await waitFor(() => exists(path.join(report, "grand.done.json")), 15_000, "descendant end").catch(() => {});
      [report, work, recs].forEach(removeDir);
    }
  });
});

describe("[genuine] graceful exit with an engine-records folder", () => {
  it("an EMPTY engine-records folder does not stop the exit hook from removing the folder", async () => {
    const c = startChild(["folder", "emptyEngines"]);
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    assert.ok(!exists(info.folder));
  });

  it("an engine record keeps the folder AND its ownership record at exit; cleanup keeps it too (pending = unknown)", async () => {
    const c = startChild(["folder", "engineRecord"]);
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    try {
      assert.ok(exists(path.join(info.folder, owner.RECORD)));
      assert.equal(records.list(path.join(info.folder, ".engines")).records.length, 1);
      await cleanupUploads({ logger: quiet });
      assert.ok(exists(info.folder), "its owner is dead, but its engine is not proven finished");
    } finally {
      removeDir(info.folder); // manual cleanup
    }
  });
});

// writeAtomic (utils/engineRecords.js) writes a temporary file and renames it into
// place. A worker thread stopped mid-write leaves that temporary file behind; it
// never stood for an engine. At exit it is debris only if no thread of this process
// that writes records is still alive; records themselves are never removed here.
describe("[genuine] graceful exit with leftover temporary record files", () => {
  const temps = folder => fs.readdirSync(path.join(folder, ".engines"));

  it("only temporary files and no record-writing thread alive: the folder is removed at exit", async () => {
    const c = startChild(["folder", "engineTemp"]);
    const info = await c.ready;
    assert.deepEqual(temps(info.folder), [info.tempName]);
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    assert.ok(!exists(info.folder));
  });

  it("the real job pool's worker still alive at exit: folder, ownership record and file kept; the next cleanup removes it once the owner is dead", async () => {
    const c = startChild(["folder", "engineTempPoolLive"]);
    const info = await c.ready;
    assert.equal(info.recordWriters, 1, "the pool's worker thread is counted as a record writer");
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    try {
      assert.ok(exists(path.join(info.folder, owner.RECORD)), "ownership record kept");
      assert.deepEqual(temps(info.folder), [info.tempName], "a write could still have been in progress");
      await cleanupUploads({ logger: quiet });
      assert.ok(!exists(info.folder), "owner proven dead and no engine record: removed by the next cleanup");
    } finally {
      removeDir(info.folder);
    }
  });

  it("the real job pool closed before exit (its worker has exited): the same files are abandoned and removed", async () => {
    const c = startChild(["folder", "engineTempPoolClosed"]);
    const info = await c.ready;
    assert.equal(info.recordWriters, 0);
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    assert.ok(!exists(info.folder));
  });

  it("a temporary file next to a pending engine record: the record is never deleted and the folder is kept", async () => {
    const c = startChild(["folder", "engineTempAndRecord"]);
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    try {
      assert.ok(exists(path.join(info.folder, ".engines", info.recordFile)), "pending record kept");
      assert.ok(exists(path.join(info.folder, owner.RECORD)));
      await cleanupUploads({ logger: quiet });
      assert.ok(exists(info.folder), "pending = unknown: cleanup keeps it too");
    } finally {
      removeDir(info.folder); // manual cleanup
    }
  });

  it("a *.tmp that is not a record write's temporary file keeps the folder", async () => {
    const c = startChild(["folder", "engineTempOther"]);
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    try {
      assert.ok(exists(path.join(info.folder, ".engines", "notes.tmp")));
      assert.ok(exists(path.join(info.folder, owner.RECORD)));
    } finally {
      removeDir(info.folder);
    }
  });
});

// A message from a worker the pool has already replaced. The kill is real (real
// processes, the real handler and killTree); the late messages themselves are
// emitted on the replaced worker, because a real one cannot be timed reliably. They
// are emitted when the pool calls terminate() on it: the pool has already replaced
// it (slot.worker is no longer it) and it has not exited yet (Node removes a
// worker's "message" listeners once it has exited, so later emits reach nothing).
describe("[genuine kill, simulated message timing] late child messages from a replaced worker", () => {
  it("a late \"exit\" never kills its pid (it may belong to another process by now); a late \"start\" still kills the untracked engine", async () => {
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const untracked = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 3, timeoutMs: 1000, workerFile: MISBEHAVE_WORKER, logger: quiet });
    try {
      await waitFor(() => pidAlive(bystander.pid) && pidAlive(untracked.pid), 10_000, "both processes up");
      await pool.run("echo", { n: 1 });
      const replaced = pool.slots[0].worker;
      const delivered = {};
      const terminate = replaced.terminate.bind(replaced);
      replaced.terminate = () => {
        delivered.slotStillThisWorker = pool.slots[0].worker === replaced;
        delivered.listeners = replaced.listenerCount("message");
        replaced.emit("message", { type: "child", action: "exit", pid: bystander.pid });
        replaced.emit("message", { type: "child", action: "start", pid: untracked.pid });
        return terminate();
      };
      await assert.rejects(pool.run("sleep", { ms: 10_000 }), err => err.code === "PROCESSING_TIMEOUT");
      assert.equal(delivered.slotStillThisWorker, false, "emitted after the pool replaced the worker");
      assert.ok(delivered.listeners > 0, "the pool's handler was still attached, so both messages reached it");

      await waitFor(() => !pidAlive(untracked.pid), 15_000, "the late-started engine is killed");
      await sleep(3000); // a taskkill for the bystander, had one been started, would have ended it by now
      assert.ok(pidAlive(bystander.pid), "a late exit message must not kill anything");
      assert.equal(bystander.exitCode, null);
    } finally {
      await pool.close();
      for (const proc of [bystander, untracked]) { try { proc.kill(); } catch { /* gone */ } }
    }
  });
});

describe("[simulated failure] partial removal of a dead folder", () => {
  it("the ownership record is removed last: kept while anything else remains, the next pass finishes", async () => {
    const dir = path.join(uploadsBase, `.dead-${crypto.randomBytes(8).toString("hex")}-t`);
    fs.mkdirSync(path.join(dir, ".engines"), { recursive: true });
    fs.writeFileSync(path.join(dir, owner.RECORD), JSON.stringify({ version: 1, pid: 1 }));
    fs.writeFileSync(path.join(dir, "blocker.bin"), "x");
    fs.writeFileSync(path.join(dir, ".engines", "r.json"), "{}");
    try {
      const { logger, entries } = captureLogger();
      const failing = async (target, options) => {
        if (path.basename(target) === "blocker.bin") throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return fs.promises.rm(target, options);
      };
      assert.equal(await removeDeadRemains(dir, { logger, rm: failing }), false);
      assert.ok(exists(path.join(dir, owner.RECORD)), "evidence kept while the removal is incomplete");
      assert.ok(exists(path.join(dir, "blocker.bin")));
      assert.ok(entries.some(e => e.fields.entry === "blocker.bin" && e.fields.code === "EBUSY"));
      assert.ok(!JSON.stringify(entries).includes(uploadsBase), "names only, no paths");
      await cleanupUploads({ logger: quiet }); // the next pass finishes it
      assert.ok(!exists(dir));
    } finally {
      removeDir(dir);
    }
  });
});

// Requests in THIS process with a stub pool whose worker records an engine for the
// job. Last in the file: a job held for good stays registered in this process.
describe("jobs held by their engine records (request handler)", () => {
  async function withStubPool(fn) {
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 3, timeoutMs: 30_000, workerFile: LIFECYCLE_WORKER, logger: quiet });
    jobPool.setPool(pool);
    try {
      return await fn(pool);
    } finally {
      jobPool.setPool(realPool);
      await pool.close();
    }
  }
  const request = async level => helpers.upload(base, "/compress-pdf-file", [{ data: await helpers.fixtures.textPdf(1), type: helpers.MIME.pdf, name: "a.pdf" }], { level });
  const jobFolders = () => fs.readdirSync(uploadRoot).filter(name => name.startsWith("job-"));

  it("[genuine Linux] engine group alive: the job folder and its registration are held, survive an expired sweep, and are cleaned once the group is gone", { skip: !isLinux }, async () => {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    await waitFor(() => records.groupState(holder.pid) === "running", 5000, "holder group");
    try {
      await withStubPool(async () => {
        const res = await request(`engineAlive:${holder.pid}`);
        assert.equal(res.status, 200);
        await svc.settled();
        const [job] = jobFolders();
        assert.ok(job, "job folder held");
        assert.equal(svc.heldJobs(), 1);
        assert.ok(svc.inUsePaths().has(path.join(uploadRoot, job)), "still registered as in use");
        const old = new Date(Date.now() - 3 * 3600_000);
        fs.utimesSync(path.join(uploadRoot, job), old, old);
        await cleanupUploads({ logger: quiet, olderThanMs: 0 });
        assert.ok(exists(path.join(uploadRoot, job)), "the sweep never removes it");
        process.kill(-holder.pid, "SIGKILL");
        await waitFor(() => svc.heldJobs() === 0 && !jobFolders().length, 15_000, "release after the group is gone");
        assert.ok(!svc.inUsePaths().has(path.join(uploadRoot, job)), "released only after cleanup");
        assert.deepEqual(records.list(path.join(uploadRoot, ".engines")).records, []);
      });
    } finally {
      try { process.kill(-holder.pid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("[simulated record] an engine never proven finished (pending): held for good, logged as needing manual cleanup", async () => {
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args);
    try {
      await withStubPool(async () => {
        const res = await request("enginePending");
        assert.equal(res.status, 200, "the user still gets the result");
        await svc.settled();
        await sleep(300);
      });
    } finally {
      console.error = original;
    }
    const [job] = jobFolders();
    assert.ok(job, "job folder kept");
    assert.ok(svc.inUsePaths().has(path.join(uploadRoot, job)));
    const entry = logged.find(([, message]) => /manual cleanup is required/.test(message));
    assert.ok(entry, "logged");
    assert.equal(entry[0].item, job);
    assert.ok(!JSON.stringify(entry).includes(uploadRoot), "no full path");
    // Manual cleanup (what the log asks for): the held job folder, its upload and its
    // engine record, so this test leaves nothing behind.
    for (const name of fs.readdirSync(uploadRoot)) {
      if (name !== owner.RECORD && name !== ".engines") removeDir(path.join(uploadRoot, name));
    }
    for (const { file } of records.list(path.join(uploadRoot, ".engines")).records) fs.unlinkSync(file);
  });
});
