// Test-only: every test process works in an isolated temporary uploads folder, never
// in the project's real uploads/ (2026-12-11: a test's real cleanup pass deleted
// leftover folders there). Load it before any app module; test/helpers.js does.
//
//  * No QC_UPLOADS_DIR (or blank): this process creates <OS temp>/qc-test-uploads-XXXXXX/
//    holding an owner marker (its pid) and an empty uploads/, and sets QC_UPLOADS_DIR
//    to that uploads/ as a canonical absolute path. Child processes inherit it, so
//    cross-process cleanup tests share the one isolated folder.
//  * QC_UPLOADS_DIR inherited: trusted ONLY if it is exactly such a folder: absolute;
//    an existing real directory (no link, junction or 8.3 alias anywhere in its
//    path); named uploads/ inside a qc-test-uploads-XXXXXX folder directly in the OS
//    temp folder; whose owner marker is a regular file naming a running process; and
//    not the project's real uploads/ or anything inside it. Anything else throws
//    before this module creates, changes or removes anything.
//  * Only the process that created the folder removes it, at process exit, after
//    checking it is still exactly that folder, and never if anything inside it is a
//    symbolic link or junction (the removal must never reach outside it). A refusal
//    or a failure is reported on stderr and the folder is left in the OS temp folder.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { canonicalPath, isWithin } = require("../utils/uploadsDir"); // fs/path only, no app setup

const REAL_UPLOADS = path.resolve(__dirname, "..", "uploads");
const PREFIX = "qc-test-uploads-";
const NAME = /^qc-test-uploads-[A-Za-z0-9]{6}$/; // what fs.mkdtempSync(PREFIX) creates
const MARKER = ".qc-test-uploads-owner"; // its content: the creating process's pid
const TEMP = canonicalPath(os.tmpdir());

const isRealUploads = dir => canonicalPath(dir) === canonicalPath(REAL_UPLOADS);
const isInsideRealUploads = dir => isWithin(dir, REAL_UPLOADS);
const sameAsWritten = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function pidRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// The marker's pid if it is a regular file holding just a positive integer, else null.
function markerPid(parent) {
  const file = path.join(parent, MARKER);
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const text = fs.readFileSync(file, "utf8");
    return /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

// The canonical absolute path of an acceptable QC_UPLOADS_DIR; throws otherwise.
// Only reads (realpath, lstat, the marker); never creates or changes anything.
function validateUploadsDir(value) {
  const reject = reason => { throw new Error(`QC_UPLOADS_DIR rejected (${reason}): ${value}`); };
  if (!path.isAbsolute(value)) reject("must be an absolute path");
  const resolved = path.resolve(value);
  if (isInsideRealUploads(resolved)) reject("it is the project's real uploads/ folder or inside it");
  let real;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    reject("does not exist");
  }
  if (isInsideRealUploads(real)) reject("it is the project's real uploads/ folder or inside it");
  if (!sameAsWritten(resolved, real)) reject("its path goes through a link, junction or short-name alias");
  if (!fs.lstatSync(real).isDirectory()) reject("not a directory");
  const parent = path.dirname(real);
  if (path.basename(real) !== "uploads" || !NAME.test(path.basename(parent)) || canonicalPath(path.dirname(parent)) !== TEMP) {
    reject(`not <OS temp>${path.sep}${PREFIX}XXXXXX${path.sep}uploads`);
  }
  const pid = markerPid(parent);
  if (pid === null) reject("owner marker missing or malformed");
  if (!pidRunning(pid)) reject(`owner marker names process ${pid}, which is not running`);
  return real;
}

let created = null; // the temporary parent folder this process made (canonical)
const inherited = (process.env.QC_UPLOADS_DIR || "").trim();
if (!inherited) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  fs.writeFileSync(path.join(made, MARKER), String(process.pid));
  fs.mkdirSync(path.join(made, "uploads"));
  created = fs.realpathSync.native(made);
}
// The folder this process made passes the same checks its children will apply.
const dir = validateUploadsDir(created ? path.join(created, "uploads") : inherited);
process.env.QC_UPLOADS_DIR = dir; // canonical: the same folder from any working directory

// Every symbolic link or junction in folder (lstat: never followed), relative to it;
// "." if folder itself is one.
function findLinks(folder) {
  if (fs.lstatSync(folder).isSymbolicLink()) return ["."];
  const links = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) links.push(path.join(rel, name));
      else if (stat.isDirectory()) walk(full, path.join(rel, name));
    }
  };
  walk(folder, "");
  return links;
}

// True only for the parent folder this process created: directly in the OS temp
// folder, with our name pattern, not inside the real uploads/, and still carrying
// our marker with our pid.
function ownsFolder(folder) {
  if (!folder || canonicalPath(path.dirname(folder)) !== TEMP || !NAME.test(path.basename(folder))) return false;
  if (isInsideRealUploads(folder)) return false;
  return markerPid(folder) === process.pid;
}

let removed = false;
function removeCreated() {
  if (removed || !created) return;
  removed = true;
  if (!fs.existsSync(created)) return;
  if (!ownsFolder(created)) {
    process.stderr.write(`[isolatedUploads] not removing ${created}: it is not (or no longer) the folder this process created\n`);
    return;
  }
  let links;
  try {
    links = findLinks(created);
  } catch (err) {
    process.stderr.write(`[isolatedUploads] not removing ${created}: could not inspect it (${err.code || err.message})\n`);
    return;
  }
  if (links.length) {
    process.stderr.write(`[isolatedUploads] not removing ${created}: it contains symbolic links or junctions (${links.slice(0, 5).join(", ")})\n`);
    return;
  }
  try {
    fs.rmSync(created, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    process.stderr.write(`[isolatedUploads] could not remove the test uploads folder ${created}: ${err.code || err.message}\n`);
  }
}
// Not on "beforeExit": node:test may still run hooks after it.
process.once("exit", removeCreated);

module.exports = { dir, created, REAL_UPLOADS, MARKER, isRealUploads, isInsideRealUploads, ownsFolder, findLinks, validateUploadsDir, PREFIX };
