// QA-1a: loaded with --require into child processes that load config/env.js.
// Records every attempt to open or check a .env file inside the project folder
// (QC_ENV_PROBE_ROOT) in QC_ENV_PROBE_LOG, and refuses it as if the file did not
// exist, so the real .env is never read even when a test is wrong. Only the
// function name and the relative path are written, never any file contents.
const fs = require("fs");
const path = require("path");

const root = process.env.QC_ENV_PROBE_ROOT && path.resolve(process.env.QC_ENV_PROBE_ROOT).toLowerCase();
const log = process.env.QC_ENV_PROBE_LOG;

function protectedPath(target) {
  if (!root || target === undefined || target === null || typeof target === "number") return null;
  let resolved;
  try {
    resolved = path.resolve(String(target instanceof URL ? target.pathname : target));
  } catch {
    return null;
  }
  const lower = resolved.toLowerCase();
  if (!lower.startsWith(root + path.sep)) return null;
  const name = path.basename(lower);
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example") ? path.relative(root, lower) : null;
}

function record(fn, rel) {
  if (log) fs.appendFileSync(log, `${fn} ${rel}\n`);
}

function refused(rel) {
  return Object.assign(new Error(`ENOENT: refused by envReadProbe (${rel})`), { code: "ENOENT" });
}

for (const fn of ["readFileSync", "openSync", "statSync", "lstatSync", "accessSync", "createReadStream"]) {
  const original = fs[fn];
  fs[fn] = function probed(target, ...rest) {
    const rel = protectedPath(target);
    if (rel) { record(fn, rel); throw refused(rel); }
    return original.call(this, target, ...rest);
  };
}
const existsSync = fs.existsSync;
fs.existsSync = function probedExists(target) {
  const rel = protectedPath(target);
  if (rel) { record("existsSync", rel); return false; }
  return existsSync.call(this, target);
};
for (const fn of ["readFile", "open", "stat", "access"]) {
  const original = fs[fn];
  fs[fn] = function probedAsync(target, ...rest) {
    const rel = protectedPath(target);
    if (rel) {
      record(fn, rel);
      const callback = rest.reverse().find(arg => typeof arg === "function");
      if (callback) return process.nextTick(callback, refused(rel));
      throw refused(rel);
    }
    return original.call(this, target, ...rest);
  };
}
for (const fn of ["readFile", "open", "stat", "access"]) {
  const original = fs.promises[fn];
  fs.promises[fn] = async function probedPromise(target, ...rest) {
    const rel = protectedPath(target);
    if (rel) { record(`promises.${fn}`, rel); throw refused(rel); }
    return original.call(this, target, ...rest);
  };
}
