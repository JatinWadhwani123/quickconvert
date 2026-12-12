// QC_UPLOADS_DIR: tests never touch the project's real uploads/ (2026-12-11: a real
// cleanup pass run by a test deleted leftover folders there). Every test process
// gets its own temporary uploads folder (test/isolatedUploads.js, loaded by
// helpers.js), child processes inherit it, and production keeps its default.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync, spawnSync } = require("child_process");

const helpers = require("./helpers"); // must be first: test environment + isolated uploads
const isolated = require("./isolatedUploads");
const { resolveUploadsDir, DEFAULT_UPLOADS_DIR } = require("../utils/uploadsDir");
const { uploadsBase, uploadRoot } = require("../middleware/upload");
const { cleanupUploads } = require("../utils/fileCleanup");
const owner = require("../utils/uploadOwner");

const ROOT = path.join(__dirname, "..");
const REAL_UPLOADS = path.join(ROOT, "uploads");
const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quiet = { warn() {}, error() {}, info() {} };

// Everything about the real uploads/ that a test could change: every entry (names,
// types, sizes, times), recursively, and the folder's own modification time.
function realUploadsSnapshot() {
  if (!fs.existsSync(REAL_UPLOADS)) return "absent";
  const lines = [`.|${fs.statSync(REAL_UPLOADS).mtimeMs}`];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      lines.push(`${path.join(rel, name)}|${stat.isDirectory() ? "d" : "f"}|${stat.size}|${stat.mtimeMs}`);
      if (stat.isDirectory()) walk(full, path.join(rel, name));
    }
  };
  walk(REAL_UPLOADS, "");
  return lines.join("\n");
}

// A folder of another QuickConvert process that is proven dead (its pid has exited),
// as test/engines.test.js crafts it, in the given uploads folder.
async function craftDeadOwnerFolder(base) {
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise(resolve => gone.on("exit", resolve));
  const id = require("crypto").randomBytes(8).toString("hex");
  const folder = path.join(base, `p-${id}`);
  fs.mkdirSync(folder);
  const own = JSON.parse(fs.readFileSync(path.join(uploadRoot, owner.RECORD), "utf8"));
  fs.writeFileSync(path.join(folder, owner.RECORD), JSON.stringify({
    version: 1, instanceId: id, pid: gone.pid, platform: process.platform, hostname: os.hostname(), createdAt: Date.now(),
    ...(isLinux ? { bootId: own.bootId, pidNs: own.pidNs, startTicks: "1" } : {}),
    ...(isWindows ? { osStartFileTime: "116444736000000000" } : {})
  }));
  fs.writeFileSync(path.join(folder, "work.bin"), "x");
  return folder;
}

let realBefore;
before(() => { realBefore = realUploadsSnapshot(); });
after(async () => {
  await require("../services/jobPool").getPool().close(); // the real pool the upload test used (its worker would keep this process alive)
  assert.equal(realUploadsSnapshot(), realBefore, "the project's real uploads/ was not touched by this file");
});

describe("upload folder resolution (utils/uploadsDir.js)", () => {
  it("tests without QC_UPLOADS_DIR (missing or blank) fail: never the real uploads/", () => {
    for (const value of [undefined, "", "   "]) {
      assert.throws(() => resolveUploadsDir({ NODE_ENV: "test", QC_UPLOADS_DIR: value }), /NODE_ENV=test requires QC_UPLOADS_DIR/, JSON.stringify(value));
    }
  });

  it("set in tests: its absolute path; relative paths and the real uploads/ (or inside it) are refused", () => {
    const abs = path.join(os.tmpdir(), "qc-some-folder");
    assert.equal(resolveUploadsDir({ NODE_ENV: "test", QC_UPLOADS_DIR: abs }), abs);
    assert.equal(resolveUploadsDir({ NODE_ENV: "test", QC_UPLOADS_DIR: `  ${abs}  ` }), abs);
    for (const value of ["rel/dir", "uploads", "."]) {
      assert.throws(() => resolveUploadsDir({ NODE_ENV: "test", QC_UPLOADS_DIR: value }), /must be an absolute path/, value);
    }
    const inside = [REAL_UPLOADS, path.join(ROOT, ".", "uploads"), path.join(REAL_UPLOADS, "p-0000000000000000"), path.join(REAL_UPLOADS, "a", "b")];
    if (isWindows) inside.push(REAL_UPLOADS.toUpperCase());
    for (const value of inside) {
      assert.throws(() => resolveUploadsDir({ NODE_ENV: "test", QC_UPLOADS_DIR: value }), /real uploads\/ folder or a folder inside it/, value);
    }
  });

  it("outside tests the variable is ignored: production and development keep the default", () => {
    const abs = path.join(os.tmpdir(), "qc-some-folder");
    assert.equal(DEFAULT_UPLOADS_DIR, path.join(ROOT, "uploads"));
    for (const NODE_ENV of ["production", "development", undefined]) {
      for (const QC_UPLOADS_DIR of [abs, undefined, "", "relative", REAL_UPLOADS]) {
        assert.equal(resolveUploadsDir({ NODE_ENV, QC_UPLOADS_DIR }), DEFAULT_UPLOADS_DIR, `${NODE_ENV} ${QC_UPLOADS_DIR}`);
      }
    }
    assert.equal(resolveUploadsDir(), DEFAULT_UPLOADS_DIR);
  });
});

describe("this test process uses an isolated uploads folder", () => {
  it("the upload middleware, the cleanup and helpers all use the same isolated folder, never the real one", () => {
    assert.equal(uploadsBase, path.resolve(process.env.QC_UPLOADS_DIR));
    assert.equal(uploadsBase, isolated.dir);
    assert.equal(helpers.UPLOADS, uploadsBase);
    assert.equal(path.dirname(uploadRoot), uploadsBase, "this process's own folder is inside it");
    assert.equal(isolated.isRealUploads(uploadsBase), false);
    assert.notEqual(uploadsBase.toLowerCase(), REAL_UPLOADS.toLowerCase());
    assert.ok(isolated.created, "this test process created it");
    assert.equal(path.dirname(isolated.created), path.resolve(os.tmpdir()), "under the OS temp folder");
    assert.equal(isolated.ownsFolder(isolated.created), true);
  });

  it("a real upload and the REAL cleanup pass run in the isolated folder (a dead owner's folder there is removed)", async () => {
    assert.equal(isolated.isRealUploads(uploadsBase), false, "never run the real cleanup over the real uploads/");
    const dead = await craftDeadOwnerFolder(uploadsBase);
    const { base, close } = await helpers.startServer();
    try {
      const res = await helpers.upload(base, "/compress-image", [{ data: await helpers.fixtures.jpeg(300, 200), type: helpers.MIME.jpeg, name: "a.jpg" }], { quality: "60" });
      assert.equal(res.status, 200);
      assert.deepEqual(await helpers.uploadsLeft(), []);
      const summary = await cleanupUploads({ logger: quiet });
      assert.equal(fs.existsSync(dead), false, "the real cleanup removed the dead owner's folder in the isolated folder");
      assert.ok(summary.deadFolders >= 1);
      assert.ok(fs.existsSync(uploadRoot), "this live process's folder is kept");
    } finally {
      await close();
    }
  });

  it("every test file loads the isolation (helpers.js or isolatedUploads.js) before any app module", () => {
    const files = fs.readdirSync(__dirname).filter(name => name.endsWith(".test.js"));
    assert.ok(files.length >= 20);
    for (const name of files) {
      const source = fs.readFileSync(path.join(__dirname, name), "utf8");
      const isolation = source.search(/require\(["']\.\/(helpers|isolatedUploads)["']\)/);
      const appModule = source.search(/require\(["']\.\.\//);
      assert.ok(isolation >= 0, `${name} does not load helpers.js or isolatedUploads.js`);
      assert.ok(appModule < 0 || isolation < appModule, `${name} loads an app module before the isolation`);
    }
  });
});

describe("child processes", () => {
  it("inherit the isolated folder: a child's own folder is created there, never in the real uploads/", () => {
    const out = execFileSync(process.execPath, ["-e",
      "const u = require('./middleware/upload'); process.stdout.write(JSON.stringify({ base: u.uploadsBase, root: u.uploadRoot }))"
    ], { cwd: ROOT, env: process.env, encoding: "utf8", timeout: 30_000 });
    const child = JSON.parse(out);
    assert.equal(child.base, uploadsBase);
    assert.equal(path.dirname(child.root), uploadsBase);
    assert.equal(fs.existsSync(child.root), false, "its empty folder was removed at its exit, as usual");
    assert.ok(fs.existsSync(isolated.created), "a child never removes the folder its parent created");
  });

  it("the real server.js runs its startup cleanup in the isolated folder", async () => {
    assert.equal(isolated.isRealUploads(uploadsBase), false, "never start server.js over the real uploads/");
    const dead = await craftDeadOwnerFolder(uploadsBase);
    const port = 43000 + Math.floor(Math.random() * 2000);
    const output = [];
    const server = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "test", PORT: String(port), MONGO_URI: "mongodb://127.0.0.1:1/never-connects", JWT_SECRET: "uploads-dir-".padEnd(48, "x"), ENABLE_REQUEST_LOGS: "false", QC_TEST_MONGO_URI: "" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const exited = new Promise(resolve => server.once("exit", resolve));
    server.stdout.on("data", d => output.push(String(d)));
    server.stderr.on("data", d => output.push(String(d)));
    try {
      for (let i = 0; i < 600 && !/running on port/.test(output.join("")); i += 1) await sleep(50);
      assert.match(output.join(""), /running on port/, "server.js finished its startup cleanup and listens");
      assert.equal(fs.existsSync(dead), false, "its startup cleanup removed the dead owner's folder in the isolated folder");
    } finally {
      server.kill();
      await exited;
    }
  });

  it("a child started without QC_UPLOADS_DIR creates its own isolated folder and removes it when it exits", () => {
    const env = { ...process.env };
    delete env.QC_UPLOADS_DIR;
    const out = execFileSync(process.execPath, ["-e",
      "const i = require('./test/isolatedUploads'); process.stdout.write(JSON.stringify({ dir: i.dir, created: i.created }))"
    ], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
    const child = JSON.parse(out);
    assert.notEqual(child.dir, uploadsBase);
    assert.equal(path.dirname(child.created), path.resolve(os.tmpdir()));
    assert.equal(fs.existsSync(child.created), false, "removed at its exit");
  });

  it("a test process with NODE_ENV=test and NO QC_UPLOADS_DIR fails before creating anything (I1)", () => {
    const env = { ...process.env, NODE_ENV: "test" };
    delete env.QC_UPLOADS_DIR;
    const tempBefore = testFoldersInTemp();
    for (const code of ["require('./middleware/upload')", "require('./utils/fileCleanup')", "require('./server')"]) {
      const run = spawnSync(process.execPath, ["-e", code], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
      assert.notEqual(run.status, 0, `${code} must fail`);
      assert.match(run.stderr, /NODE_ENV=test requires QC_UPLOADS_DIR/, code);
      assert.doesNotMatch(run.stdout + run.stderr, /running on port/, code);
    }
    assert.equal(realUploadsSnapshot(), realBefore, "nothing created in or changed in the real uploads/");
    assert.deepEqual(testFoldersInTemp(), tempBefore, "no temporary uploads folder created either");
  });
});

/* -------------------------------------- inherited QC_UPLOADS_DIR values (I2, M3) */

const ISOLATED = path.join(__dirname, "isolatedUploads.js");
// A process that loads only test/isolatedUploads.js with the given QC_UPLOADS_DIR.
function inheritInChild(value, { cwd = ROOT } = {}) {
  const run = spawnSync(process.execPath, ["-e",
    `const i = require(${JSON.stringify(ISOLATED)}); process.stdout.write(JSON.stringify({ dir: i.dir, created: i.created, env: process.env.QC_UPLOADS_DIR }))`
  ], { cwd, env: { ...process.env, QC_UPLOADS_DIR: value }, encoding: "utf8", timeout: 30_000 });
  return { status: run.status, stderr: run.stderr, result: run.status === 0 ? JSON.parse(run.stdout) : null };
}
const testFoldersInTemp = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(isolated.PREFIX)).sort();

// A folder this test makes under the OS temp folder and removes again (only it).
function makeTempFolder(prefix, t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    assert.equal(path.dirname(folder), os.tmpdir());
    assert.ok(path.basename(folder).startsWith(prefix));
    assert.deepEqual(isolated.findLinks(folder), [], "no links left before removing it");
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}
// Asserts the value is refused with the reason, and that nothing was created.
function assertRefused(value, reason, options) {
  const before = testFoldersInTemp();
  const run = inheritInChild(value, options);
  assert.notEqual(run.status, 0, `refused: ${value}`);
  assert.match(run.stderr, reason, value);
  assert.deepEqual(testFoldersInTemp(), before, "no temporary folder created");
  return run;
}

describe("inherited QC_UPLOADS_DIR values are validated before they are trusted", () => {
  it("valid: this process's folder is accepted (any spelling, any working directory) and passed on in canonical form", () => {
    const spellings = [isolated.dir, `${isolated.dir}${path.sep}`, path.join(isolated.dir, "..", "uploads"), `  ${isolated.dir}  `];
    if (isWindows) spellings.push(isolated.dir.toUpperCase());
    for (const value of spellings) {
      for (const cwd of [ROOT, os.tmpdir()]) {
        const run = inheritInChild(value, { cwd });
        assert.equal(run.status, 0, `${value} from ${cwd}: ${run.stderr}`);
        assert.equal(run.result.dir, isolated.dir);
        assert.equal(run.result.env, isolated.dir, "the canonical path is written back for its own children");
        assert.equal(run.result.created, null, "an inherited folder is never this child's to remove");
      }
    }
    assert.ok(fs.existsSync(isolated.dir), "children never remove the inherited folder");
    assert.equal(process.env.QC_UPLOADS_DIR, isolated.dir, "this process's own value is canonical too");
  });

  it("relative paths are refused, from any working directory", () => {
    assertRefused("uploads", /must be an absolute path/);
    assertRefused(path.relative(ROOT, isolated.dir), /must be an absolute path/);
    assertRefused(path.relative(os.tmpdir(), isolated.dir), /must be an absolute path/, { cwd: os.tmpdir() });
    assertRefused(`.${path.sep}uploads`, /must be an absolute path/);
  });

  it("the real uploads/ and anything inside it are refused (existing or not), without touching it", () => {
    const values = [REAL_UPLOADS, path.join(ROOT, ".", "uploads"), path.join(REAL_UPLOADS, "qc-test-uploads-abcdef", "uploads"), path.join(REAL_UPLOADS, "uploads")];
    if (isWindows) values.push(REAL_UPLOADS.toUpperCase());
    for (const value of values) assertRefused(value, /real uploads\/ folder or inside it/);
    assert.equal(realUploadsSnapshot(), realBefore);
  });

  it("unrelated folders are refused: elsewhere on disk, or in the OS temp folder without the expected structure", t => {
    const missing = path.join(path.parse(ROOT).root, `qc-backup-${process.pid}-${Date.now()}`, "uploads-copy");
    assertRefused(missing, /does not exist/);
    assert.equal(fs.existsSync(path.dirname(missing)), false, "nothing created there");

    const unrelated = makeTempFolder("qc-unrelated-", t);
    fs.mkdirSync(path.join(unrelated, "uploads"));
    fs.writeFileSync(path.join(unrelated, isolated.MARKER), String(process.pid));
    fs.writeFileSync(path.join(unrelated, "uploads", "keep.txt"), "k");
    for (const value of [unrelated, path.join(unrelated, "uploads"), os.tmpdir(), isolated.created, ROOT]) {
      assertRefused(value, /not <OS temp>/);
    }
    // The expected name, but not directly in the OS temp folder.
    const nested = path.join(unrelated, "qc-test-uploads-abcdef");
    fs.mkdirSync(path.join(nested, "uploads"), { recursive: true });
    fs.writeFileSync(path.join(nested, isolated.MARKER), String(process.pid));
    assertRefused(path.join(nested, "uploads"), /not <OS temp>/);
    assert.equal(fs.readFileSync(path.join(unrelated, "uploads", "keep.txt"), "utf8"), "k", "left untouched");
  });

  it("a missing or malformed owner marker is refused", async t => {
    const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    await new Promise(resolve => gone.on("exit", resolve));
    const fake = makeTempFolder(isolated.PREFIX, t); // the real name pattern
    const uploads = path.join(fake, "uploads");
    fs.mkdirSync(uploads);
    const marker = path.join(fake, isolated.MARKER);
    assertRefused(uploads, /owner marker missing or malformed/);
    for (const content of ["", "abc", `${process.pid}\n`, ` ${process.pid}`, "0", "-5", `${process.pid}x`, "1e3"]) {
      fs.writeFileSync(marker, content);
      assertRefused(uploads, /owner marker missing or malformed/);
    }
    fs.writeFileSync(marker, String(gone.pid));
    assertRefused(uploads, new RegExp(`names process ${gone.pid}, which is not running`));
    fs.rmSync(marker);
    fs.mkdirSync(marker);
    assertRefused(uploads, /owner marker missing or malformed/, undefined);
    fs.rmdirSync(marker);
    // Positive control: the same folder with a valid marker is accepted.
    fs.writeFileSync(marker, String(process.pid));
    const ok = inheritInChild(uploads);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.result.dir, fs.realpathSync.native(uploads));
  });

  it("a path through a link or junction is refused, even to a valid folder", t => {
    const holder = makeTempFolder("qc-linkpath-", t);
    const link = path.join(holder, "to-isolated");
    fs.symlinkSync(isolated.created, link, isWindows ? "junction" : "dir");
    try {
      assertRefused(path.join(link, "uploads"), /link, junction or short-name alias/);
    } finally {
      fs.unlinkSync(link); // the link only, never its target
    }
    assert.ok(fs.existsSync(isolated.dir), "the link target is untouched");
  });
});

/* -------------------------------------------- removal never follows links (M4) */

describe("removing the temporary folder never follows a link or junction", () => {
  it("a link inside the folder: removal is refused and reported; the link's (throwaway) target is untouched", t => {
    const target = makeTempFolder("qc-link-target-", t);
    fs.writeFileSync(path.join(target, "keep.txt"), "must survive");
    const env = { ...process.env };
    delete env.QC_UPLOADS_DIR; // the child creates (and at exit would remove) its own folder
    const run = spawnSync(process.execPath, ["-e", `
      const fs = require("fs"), path = require("path");
      const i = require(${JSON.stringify(ISOLATED)});
      fs.mkdirSync(path.join(i.dir, "nested"));
      fs.symlinkSync(process.argv[1], path.join(i.dir, "nested", "link-out"), process.platform === "win32" ? "junction" : "dir");
      process.stdout.write(JSON.stringify({ created: i.created }));
    `, target], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    const { created } = JSON.parse(run.stdout);
    const link = path.join(created, "uploads", "nested", "link-out");
    t.after(() => {
      // Remove the child's leftover folder: the link itself first (never its target).
      assert.equal(path.dirname(created), os.tmpdir());
      assert.ok(path.basename(created).startsWith(isolated.PREFIX));
      if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
      assert.deepEqual(isolated.findLinks(created), []);
      fs.rmSync(created, { recursive: true, force: true });
    });
    assert.match(run.stderr, /not removing .*contains symbolic links or junctions/);
    assert.match(run.stderr, /link-out/);
    assert.ok(fs.existsSync(created), "the folder was left in place");
    assert.ok(fs.lstatSync(link).isSymbolicLink(), "the link is still there");
    assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "must survive");
    assert.deepEqual(isolated.findLinks(created), [path.join("uploads", "nested", "link-out")]);
  });

  it("without links the same child removes its folder at exit (control)", () => {
    const env = { ...process.env };
    delete env.QC_UPLOADS_DIR;
    const run = spawnSync(process.execPath, ["-e", `
      const fs = require("fs"), path = require("path");
      const i = require(${JSON.stringify(ISOLATED)});
      fs.mkdirSync(path.join(i.dir, "nested"));
      fs.writeFileSync(path.join(i.dir, "nested", "file.bin"), "x");
      process.stdout.write(JSON.stringify({ created: i.created }));
    `], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    assert.equal(fs.existsSync(JSON.parse(run.stdout).created), false);
  });
});
