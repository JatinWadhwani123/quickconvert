const fs = require("fs");
const path = require("path");

// Where the shared uploads/ folder is (each process works in its own p-<id>
// subfolder of it, see utils/uploadOwner.js).
//
// Production and development: always the app's own uploads/ folder, as before
// (QC_UPLOADS_DIR is ignored, so a stray value can never move production uploads).
// Tests (NODE_ENV=test): QC_UPLOADS_DIR is REQUIRED and must be an absolute path
// outside the project's real uploads/. test/isolatedUploads.js (loaded by
// test/helpers.js) sets it for every test process and child processes inherit it.
// A test process without it fails here, before anything is created, instead of
// silently using (and cleaning) the real uploads/ folder.
const DEFAULT_UPLOADS_DIR = path.join(__dirname, "..", "uploads");

// The real location of a path, for comparisons: links, junctions and 8.3 names of
// its nearest existing ancestor resolved; lower case on Windows (case-insensitive).
function canonicalPath(target) {
  let existing = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break; // nothing of it exists: compare as written
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const full = path.join(existing, ...rest);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

// True when target is root itself or anything inside it.
function isWithin(target, root) {
  const t = canonicalPath(target);
  const r = canonicalPath(root);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function resolveUploadsDir({ NODE_ENV, QC_UPLOADS_DIR } = {}) {
  if (NODE_ENV !== "test") return DEFAULT_UPLOADS_DIR;
  const value = typeof QC_UPLOADS_DIR === "string" ? QC_UPLOADS_DIR.trim() : "";
  if (!value) {
    throw new Error("NODE_ENV=test requires QC_UPLOADS_DIR (an isolated temporary uploads folder: load test/helpers.js or test/isolatedUploads.js first); refusing to use the project's real uploads/ folder");
  }
  if (!path.isAbsolute(value)) throw new Error("QC_UPLOADS_DIR must be an absolute path in tests");
  if (isWithin(value, DEFAULT_UPLOADS_DIR)) {
    throw new Error("QC_UPLOADS_DIR must not be the project's real uploads/ folder or a folder inside it");
  }
  return path.resolve(value);
}

module.exports = { resolveUploadsDir, DEFAULT_UPLOADS_DIR, canonicalPath, isWithin };
