// Step 3 (P28-03): per-process upload folders. A process may delete another
// process's folder only when that owner is PROVEN dead; age alone never proves it,
// and anything unprovable is kept and logged.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fork, spawn } = require("child_process");

const helpers = require("./helpers");
const { uploadRoot, uploadsBase, instanceId } = require("../middleware/upload");
const owner = require("../utils/uploadOwner");
const { cleanupUploads, DEAD_PREFIX } = require("../utils/fileCleanup");
const { inUsePaths, settled } = require("../services/fileToolsService");
const jobPool = require("../services/jobPool");

const CHILD = path.join(__dirname, "workers", "uploadOwnerChild.js");
const ROOT = path.join(__dirname, "..");
const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";

const ownRecord = () => JSON.parse(fs.readFileSync(path.join(uploadRoot, owner.RECORD), "utf8"));
const exists = p => fs.existsSync(p);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function captureLogger() {
  const entries = [];
  return { entries, logger: { warn: (fields, message) => entries.push({ fields, message }), error() {}, info() {} } };
}

// A crafted folder of another "process" with the given record (or none / raw text).
function craftFolder(record, { raw = null, files = [] } = {}) {
  const id = crypto.randomBytes(8).toString("hex");
  const folder = path.join(uploadsBase, `p-${id}`);
  fs.mkdirSync(folder);
  if (raw !== null) fs.writeFileSync(path.join(folder, owner.RECORD), raw);
  else if (record) fs.writeFileSync(path.join(folder, owner.RECORD), JSON.stringify({ version: 1, instanceId: id, ...record }));
  for (const name of files) fs.writeFileSync(path.join(folder, name), "x");
  return folder;
}

const removeCrafted = folder => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

function startChild(...args) {
  const child = fork(CHILD, args, { stdio: ["ignore", "ignore", "pipe", "ipc"] });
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

// A plain process that is not a QuickConvert server (stands in for a pid holder).
function startPlainProcess() {
  const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  return proc;
}

const foreignSelf = { pid: 999_999_001, platform: "win32", hostname: "host-a" };

// The tool servers started here use the shared job pool; close its workers so this
// test process can exit (its folder is then removed by the exit hook).
after(async () => {
  await jobPool.getPool().close();
});

describe("ownership decisions (ownerStatus)", () => {
  const record = extra => ({ version: 1, instanceId: "a".repeat(16), pid: 4242, platform: "win32", hostname: "host-a", createdAt: 1_000_000, ...extra });
  const FT = "134413571060708040"; // a Windows FILETIME creation time
  const probe = (overrides = {}) => ({ pidState: () => "running", linuxStartTicks: () => "500", windowsStartFileTime: async () => FT, ...overrides });
  const status = (rec, self = foreignSelf, p = probe(), ownInstanceId = null) => owner.ownerStatus(rec, { self, probe: p, ownInstanceId });
  const linuxSelf = { pid: 999_999_002, platform: "linux", hostname: "host-a", bootId: "boot-1", pidNs: "pid:[1]" };
  const linuxRecord = extra => record({ platform: "linux", bootId: "boot-1", pidNs: "pid:[1]", startTicks: "500", ...extra });

  it("no or invalid record -> unknown, never dead", async () => {
    assert.equal((await status(null)).verdict, "unknown");
  });

  it("our own folder -> alive", async () => {
    assert.equal((await status(record(), foreignSelf, probe(), "a".repeat(16))).verdict, "alive");
  });

  it("another platform (e.g. Windows vs WSL) or another host -> unknown, whatever the age", async () => {
    assert.equal((await status(record({ platform: "linux", createdAt: 0 }))).verdict, "unknown");
    assert.equal((await status(record({ hostname: "host-b", createdAt: 0 }))).verdict, "unknown");
  });

  it("Linux: another boot, another pid namespace or no start identity -> unknown", async () => {
    assert.equal((await status(linuxRecord({ bootId: "boot-0" }), linuxSelf)).verdict, "unknown");
    assert.equal((await status(linuxRecord({ pidNs: "pid:[2]" }), linuxSelf)).verdict, "unknown");
    assert.equal((await status(linuxRecord({ startTicks: undefined }), linuxSelf)).verdict, "unknown");
  });

  it("the record's pid is our own pid -> dead", async () => {
    assert.equal((await status(record({ pid: foreignSelf.pid }))).verdict, "dead");
  });

  it("process gone -> dead; process state unreadable -> unknown", async () => {
    assert.equal((await status(record(), foreignSelf, probe({ pidState: () => "gone" }))).verdict, "dead");
    assert.equal((await status(record(), foreignSelf, probe({ pidState: () => "unknown" }))).verdict, "unknown");
  });

  it("Linux: same start ticks -> alive; different -> dead (pid reused); unreadable -> unknown", async () => {
    assert.equal((await status(linuxRecord(), linuxSelf)).verdict, "alive");
    assert.equal((await status(linuxRecord(), linuxSelf, probe({ linuxStartTicks: () => "501" }))).verdict, "dead");
    assert.equal((await status(linuxRecord(), linuxSelf, probe({ linuxStartTicks: () => null }))).verdict, "unknown");
  });

  it("Windows: exact creation time equal -> alive; different -> dead; missing, failed or malformed -> unknown; no clock or age involved", async () => {
    const holder = value => probe({ windowsStartFileTime: async () => value });
    const withId = extra => record({ osStartFileTime: FT, ...extra });
    assert.equal((await status(withId(), foreignSelf, holder(FT))).verdict, "alive");
    assert.equal((await status(withId(), foreignSelf, holder("134413571060708041"))).verdict, "dead", "a different process holds the pid");
    assert.equal((await status(withId(), foreignSelf, holder(null))).verdict, "unknown", "query failed or denied");
    assert.equal((await status(withId(), foreignSelf, holder("1.3e17"))).verdict, "unknown", "unexpected output");
    assert.equal((await status(withId(), foreignSelf, holder(""))).verdict, "unknown");
    assert.equal((await status(record(), foreignSelf, holder(FT))).verdict, "unknown", "record without the identity");
    assert.equal((await status(withId({ osStartFileTime: "yesterday" }), foreignSelf, holder(FT))).verdict, "unknown");
    // createdAt (wall clock) plays no part: far past, far future, same verdicts.
    for (const createdAt of [0, 9_999_999_999_999]) {
      assert.equal((await status(withId({ createdAt }), foreignSelf, holder(FT))).verdict, "alive");
      assert.equal((await status(withId({ createdAt }), foreignSelf, holder("134413571060708041"))).verdict, "dead");
    }
  });

  it("other platforms: a running pid can never be proven dead -> unknown", async () => {
    const self = { ...foreignSelf, platform: "darwin" };
    assert.equal((await status(record({ platform: "darwin" }), self)).verdict, "unknown");
  });

  it("parses /proc/<pid>/stat when the process name contains spaces and parentheses", () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3)); // fields 3..52
    fields[22 - 3] = "987654";
    const stat = `1234 (my (odd) name ) x)) ${fields.join(" ")}\n`;
    assert.equal(owner.parseStartTicks(stat), "987654");
    assert.equal(owner.parseStartTicks("1234 (plain) S 1"), null, "too few fields");
    assert.equal(owner.parseStartTicks("garbage"), null);
  });
});

describe("own folder", () => {
  it("is uploads/p-<id> with a complete ownership record for this process", () => {
    assert.equal(path.dirname(uploadRoot), uploadsBase);
    assert.match(path.basename(uploadRoot), owner.FOLDER_PATTERN);
    const record = ownRecord();
    assert.equal(record.pid, process.pid);
    assert.equal(record.instanceId, instanceId);
    if (isLinux) assert.ok(record.startTicks && record.bootId && record.pidNs);
  });

  it("Windows: once ready, the record carries this process's exact OS creation time", { skip: !isWindows }, async () => {
    await require("../middleware/upload").ownerIdentityReady;
    const value = await owner.windowsStartFileTime(process.pid);
    assert.match(value, owner.FILETIME_PATTERN);
    assert.equal(ownRecord().osStartFileTime, value);
    assert.equal(await owner.windowsStartFileTime(process.pid), value, "the same process always reports the same value");
  });

  it("our own folder is recreated (with its record) if something removes it", async () => {
    const { base, close } = await helpers.startServer();
    try {
      fs.rmSync(uploadRoot, { recursive: true, force: true });
      const res = await helpers.upload(base, "/compress-image", [{ data: await helpers.fixtures.jpeg(300, 200), type: helpers.MIME.jpeg, name: "a.jpg" }], { quality: "60" });
      assert.equal(res.status, 200);
      assert.equal(ownRecord().instanceId, instanceId);
      assert.deepEqual(await helpers.uploadsLeft(), []);
    } finally {
      await close();
    }
  });
});

describe("other processes' folders", () => {
  it("a live QuickConvert process's folder (with a file) is kept", async () => {
    const c = startChild("folder", "withFile");
    const info = await c.ready;
    try {
      const { logger, entries } = captureLogger();
      await cleanupUploads({ logger });
      assert.ok(exists(path.join(info.folder, "held-by-child.bin")), "the live process's file is untouched");
      assert.equal(entries.filter(e => e.fields.item === path.basename(info.folder)).length, 0, "an alive owner is not even logged");
    } finally {
      c.child.kill();
      await c.exited;
    }
    await cleanupUploads({ logger: captureLogger().logger });
    assert.ok(!exists(info.folder));
  });

  it("a hard-killed process's folder (forced termination) is removed by the next cleanup", async () => {
    const c = startChild("folder", "withFile");
    const info = await c.ready;
    c.child.kill("SIGKILL");
    await c.exited;
    assert.ok(exists(info.folder), "left behind by the kill");
    const summary = await cleanupUploads({ logger: captureLogger().logger });
    assert.ok(summary.deadFolders >= 1);
    assert.ok(!exists(info.folder));
    assert.deepEqual(fs.readdirSync(uploadsBase).filter(name => name.startsWith(DEAD_PREFIX)), []);
  });

  it("graceful exit with an empty folder: the whole folder is removed by the exit hook", async () => {
    const c = startChild("folder");
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    assert.ok(!exists(info.folder));
  });

  it("graceful exit with files left: folder AND record kept; the next cleanup proves the owner dead and removes it", async () => {
    const c = startChild("folder", "withFile");
    const info = await c.ready;
    c.child.send({ exit: true });
    assert.equal((await c.exited).code, 0);
    assert.ok(exists(path.join(info.folder, owner.RECORD)), "ownership record kept");
    assert.ok(exists(path.join(info.folder, "held-by-child.bin")));
    assert.equal(owner.readRecord(info.folder).pid, info.pid);
    await cleanupUploads({ logger: captureLogger().logger });
    assert.ok(!exists(info.folder));
  });

  it("pid reuse: a record naming a live but different process is removed", async () => {
    const plain = startPlainProcess();
    await sleep(500);
    const own = ownRecord();
    const folder = craftFolder({
      pid: plain.pid, platform: process.platform, hostname: os.hostname(),
      createdAt: Date.now(),
      ...(isLinux ? { bootId: own.bootId, pidNs: own.pidNs, startTicks: "1" } : {}),
      ...(isWindows ? { osStartFileTime: "116444736000000000" } : {}) // a creation time that is not that process's
    }, { files: ["old.bin"] });
    try {
      await cleanupUploads({ logger: captureLogger().logger });
      assert.ok(!exists(folder), "the pid now belongs to another process, so the owner is dead");
    } finally {
      plain.kill();
      removeCrafted(folder);
    }
  });

  it("the same pid with a matching identity is kept (that process is the owner)", async () => {
    const plain = startPlainProcess();
    await sleep(500);
    const own = ownRecord();
    const stat = isLinux ? fs.readFileSync(`/proc/${plain.pid}/stat`, "utf8") : null;
    const folder = craftFolder({
      pid: plain.pid, platform: process.platform, hostname: os.hostname(), createdAt: 0, // a wrong clock changes nothing
      ...(isLinux ? { bootId: own.bootId, pidNs: own.pidNs, startTicks: owner.parseStartTicks(stat) } : {}),
      ...(isWindows ? { osStartFileTime: await owner.windowsStartFileTime(plain.pid) } : {})
    }, { files: ["live.bin"] });
    try {
      await cleanupUploads({ logger: captureLogger().logger });
      assert.ok(exists(path.join(folder, "live.bin")));
    } finally {
      plain.kill();
      removeCrafted(folder);
    }
  });

  it("Windows: a live pid whose record has no exact identity, or whose creation time cannot be read, is kept and logged", { skip: !isWindows }, async () => {
    const plain = startPlainProcess();
    await sleep(500);
    const noIdentity = craftFolder({ pid: plain.pid, platform: "win32", hostname: os.hostname(), createdAt: 0 }, { files: ["a.bin"] });
    // System (pid 4): the query is denied, so its creation time cannot be read.
    const denied = craftFolder({ pid: 4, platform: "win32", hostname: os.hostname(), createdAt: 0, osStartFileTime: "116444736000000000" }, { files: ["b.bin"] });
    try {
      assert.equal(await owner.windowsStartFileTime(4), null, "genuine OS answer for pid 4: no value");
      const { logger, entries } = captureLogger();
      await cleanupUploads({ logger });
      assert.ok(exists(path.join(noIdentity, "a.bin")) && exists(path.join(denied, "b.bin")));
      assert.ok(entries.some(e => e.fields.item === path.basename(noIdentity) && /no exact start identity/.test(e.fields.reason)));
      assert.ok(entries.some(e => e.fields.item === path.basename(denied) && /start time/.test(e.fields.reason)));
    } finally {
      plain.kill();
      removeCrafted(noIdentity);
      removeCrafted(denied);
    }
  });

  it("unprovable items are kept and logged once, never deleted by age", async () => {
    const own = ownRecord();
    const old = new Date(Date.now() - 30 * 24 * 3600_000);
    const crafted = {
      otherPlatform: craftFolder({ pid: 999_999_003, platform: isWindows ? "linux" : "win32", hostname: own.hostname, createdAt: 0 }, { files: ["x"] }),
      otherHost: craftFolder({ pid: 999_999_004, platform: own.platform, hostname: "another-host", createdAt: 0 }, { files: ["x"] }),
      corrupt: craftFolder(null, { raw: "{not json", files: ["x"] }),
      noRecord: craftFolder(null, { files: ["x"] })
    };
    const staging = path.join(uploadsBase, `.init-${crypto.randomBytes(8).toString("hex")}`);
    fs.mkdirSync(staging);
    const legacy = path.join(uploadsBase, "1700000000000-legacyflatfile.pdf");
    fs.writeFileSync(legacy, "x");
    for (const p of [...Object.values(crafted), staging, legacy]) fs.utimesSync(p, old, old);
    try {
      const { logger, entries } = captureLogger();
      await cleanupUploads({ logger, olderThanMs: 0 });
      await cleanupUploads({ logger, olderThanMs: 0 });
      for (const p of [...Object.values(crafted), staging, legacy]) {
        assert.ok(exists(p), `${path.basename(p)} kept`);
        assert.equal(entries.filter(e => e.fields.item === path.basename(p)).length, 1, `${path.basename(p)} logged exactly once`);
      }
      assert.ok(!JSON.stringify(entries).includes(uploadsBase), "logs carry names, never paths");
    } finally {
      for (const p of [...Object.values(crafted), staging, legacy]) removeCrafted(p);
    }
  });

  it("leftovers of an interrupted dead-folder removal (.dead-*) are removed", async () => {
    const leftover = path.join(uploadsBase, `${DEAD_PREFIX}${crypto.randomBytes(8).toString("hex")}-x`);
    fs.mkdirSync(leftover);
    fs.writeFileSync(path.join(leftover, "rest.bin"), "x");
    await cleanupUploads({ logger: captureLogger().logger });
    assert.ok(!exists(leftover));
  });
});

describe("own-folder sweep and in-use files", () => {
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
  });

  it("expired items are removed, fresh ones kept, and the record is never touched", async () => {
    const oldFile = path.join(uploadRoot, "expired.bin");
    const freshFile = path.join(uploadRoot, "fresh.bin");
    fs.writeFileSync(oldFile, "x");
    fs.writeFileSync(freshFile, "x");
    const old = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(oldFile, old, old);
    fs.utimesSync(path.join(uploadRoot, owner.RECORD), old, old);
    await cleanupUploads({ logger: captureLogger().logger });
    assert.ok(!exists(oldFile));
    assert.ok(exists(freshFile));
    assert.ok(exists(path.join(uploadRoot, owner.RECORD)));
    fs.rmSync(freshFile);
  });

  it("an upload and job folder still used by a request are kept even when expired, and released only after cleanup", async () => {
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 2, timeoutMs: 60_000, workerFile: path.join(__dirname, "workers", "lifecycle.js"), logger: { warn() {}, error() {}, info() {} } });
    jobPool.setPool(pool);
    const controller = new AbortController();
    try {
      const pending = helpers.upload(base, "/compress-pdf-file", [{ data: await helpers.fixtures.textPdf(1), type: helpers.MIME.pdf, name: "a.pdf" }], { level: "keepWriting" }, { signal: controller.signal }).catch(err => err);
      let busy = [];
      for (let i = 0; i < 500 && busy.length < 2; i += 1) { await sleep(10); busy = [...inUsePaths()]; }
      assert.equal(busy.length, 2, "upload and job folder registered");
      const old = new Date(Date.now() - 2 * 3600_000);
      for (const p of busy) fs.utimesSync(p, old, old);
      await cleanupUploads({ logger: captureLogger().logger });
      for (const p of busy) assert.ok(exists(p), `${path.basename(p)} kept while in use`);
      controller.abort();
      await pending;
      await settled();
      assert.equal(inUsePaths().size, 0, "released after the request's cleanup");
      assert.deepEqual(helpers.uploadsNow(), []);
    } finally {
      jobPool.setPool(realPool);
      await pool.close();
    }
  });
});

describe("two servers sharing uploads/ (Experiment A regression)", () => {
  it("the real server.js starting up never touches another live server's in-flight download", async () => {
    const c = startChild("server");
    const info = await c.ready;
    let second = null;
    try {
      // Server 1: a 32 MB download, paused part-way.
      const controller = new AbortController();
      const form = new FormData();
      form.append("file", new Blob([await helpers.fixtures.textPdf(1)], { type: helpers.MIME.pdf }), "a.pdf");
      form.append("level", "big");
      const res = await fetch(`${info.base}/compress-pdf-file`, { method: "POST", body: form, signal: controller.signal });
      assert.equal(res.status, 200);
      const expected = Number(res.headers.get("content-length"));
      const reader = res.body.getReader();
      let received = (await reader.read()).value.length;
      const jobFolders = fs.readdirSync(info.folder).filter(n => n.startsWith("job-"));
      assert.equal(jobFolders.length, 1, "the download is being served from server 1's job folder");

      // Server 2: the real server.js, starting from the same app folder.
      const port = 41000 + Math.floor(Math.random() * 2000);
      const output = [];
      second = spawn(process.execPath, ["server.js"], {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: "test", PORT: String(port), MONGO_URI: "mongodb://127.0.0.1:1/never-connects", JWT_SECRET: "two-servers-".padEnd(48, "x"), ENABLE_REQUEST_LOGS: "false", QC_TEST_MONGO_URI: "" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      second.stdout.on("data", d => output.push(String(d)));
      second.stderr.on("data", d => output.push(String(d)));
      for (let i = 0; i < 600 && !/running on port/.test(output.join("")); i += 1) await sleep(50);
      assert.match(output.join(""), /running on port/, "server 2 finished its startup cleanup and listens");

      assert.ok(exists(path.join(info.folder, jobFolders[0])), "server 1's job folder survived server 2's startup");
      assert.ok(exists(path.join(info.folder, owner.RECORD)));
      assert.ok(exists(uploadRoot), "this test process's folder survived too");

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
      }
      assert.equal(received, expected, "server 1's download completed in full");
      assert.equal(expected, 32 * 1024 * 1024);
      assert.deepEqual((await c.ask({ list: true })).entries, [], "server 1 cleaned up its own files afterwards");

      // Server 2 is hard-stopped (no graceful exit): its folder is left behind and
      // is removed by the next cleanup, because its process is gone.
      second.kill("SIGKILL");
      await new Promise(resolve => second.once("exit", resolve));
      second = null;
      await cleanupUploads({ logger: captureLogger().logger });
      const left = fs.readdirSync(uploadsBase).filter(n => n !== ".gitkeep" && path.join(uploadsBase, n) !== uploadRoot && path.join(uploadsBase, n) !== info.folder);
      assert.deepEqual(left, [], "only the live processes' folders remain");
    } finally {
      if (second) second.kill("SIGKILL");
      c.child.send({ exit: true });
      await c.exited;
    }
    assert.ok(!exists(info.folder), "server 1's (empty) folder was removed by its graceful exit");
  });
});
