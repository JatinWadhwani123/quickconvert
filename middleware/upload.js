const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const multer = require("multer");
const sanitize = require("sanitize-filename");

const env = require("../config/env");
const { HttpError, badRequest, processingFailed, isFileSystemError } = require("../utils/httpError");
const { createOwnFolder, ensureOwnFolder, removeOwnFolderIfEmpty, recordOwnStartIdentity } = require("../utils/uploadOwner");
const { resolveUploadsDir } = require("../utils/uploadsDir");
const { legacyDocSupported, docNotSupported } = require("../utils/wordSupport");

// uploads/ is shared by every QuickConvert process started from this folder; each
// process keeps its files in its own subfolder with an ownership record, so no
// process can delete another live process's files (utils/uploadOwner.js).
// Always the app's uploads/ folder, except in tests with QC_UPLOADS_DIR (utils/uploadsDir.js).
const uploadsBase = resolveUploadsDir({ NODE_ENV: env.NODE_ENV, QC_UPLOADS_DIR: process.env.QC_UPLOADS_DIR });
const { folder: uploadRoot, instanceId } = createOwnFolder(uploadsBase);
// Windows: adds this process's exact creation time to its record (never rejects).
const ownerIdentityReady = recordOwnStartIdentity(uploadRoot, instanceId);
// Graceful exit: remove our folder only if nothing but its record is left.
process.on("exit", () => removeOwnFolderIfEmpty(uploadRoot));

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DOC_MIME = "application/x-cfb";

const KINDS = {
  image: {
    label: "image (JPG, PNG or WebP)",
    extensions: new Set([".jpg", ".jpeg", ".png", ".webp"]),
    mimes: new Set(["image/jpeg", "image/png", "image/webp"])
  },
  pdf: {
    label: "PDF",
    extensions: new Set([".pdf"]),
    mimes: new Set(["application/pdf"])
  },
  word: {
    label: "Word document (.docx or .doc)",
    extensions: new Set([".docx", ".doc"]),
    // Legacy .doc is an OLE compound file. It is accepted only where LibreOffice is
    // installed (utils/wordSupport.js); otherwise it is refused before processing.
    mimes: new Set([DOCX_MIME, DOC_MIME])
  }
};

// What a kind accepts, as told to the user: .doc is mentioned only when it can be converted.
function labelOf(kind) {
  return kind === "word" && !legacyDocSupported() ? "Word document (.docx)" : KINDS[kind].label;
}

function safeUploadName(originalName) {
  const parsed = path.parse(sanitize(originalName || "upload"));
  const ext = parsed.ext.toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 10);
  return `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
}

// Busboy hands multer latin1-decoded names; recover UTF-8 names (e.g. Hindi).
function decodeOriginalName(name) {
  const value = String(name || "");
  try {
    const decoded = Buffer.from(value, "latin1").toString("utf8");
    return decoded.includes("�") ? value : decoded;
  } catch {
    return value;
  }
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      ensureOwnFolder(uploadRoot, instanceId); // recreated if something removed it
      cb(null, uploadRoot);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => cb(null, safeUploadName(file.originalname))
});

// A file-system failure while an upload is stored (disk full, folder not writable,
// ...) is ours, not the client's: 500 PROCESSING_FAILED (P28-01). Multer's limit
// errors, our own HttpErrors and request-stream errors pass through unchanged.
function classifyUploadError(err) {
  return isFileSystemError(err) && !(err instanceof multer.MulterError) ? processingFailed(err, "storeUpload") : err;
}

const MULTER_METHODS = ["single", "array", "fields", "none", "any"];

function createUpload(kind) {
  const instance = createMulter(kind);
  const wrapped = {};
  for (const method of MULTER_METHODS) {
    wrapped[method] = (...args) => {
      const middleware = instance[method](...args);
      return (req, res, next) => middleware(req, res, err => next(err ? classifyUploadError(err) : undefined));
    };
  }
  return wrapped;
}

function createMulter(kind) {
  const rule = KINDS[kind];
  return multer({
    storage,
    limits: {
      fileSize: env.maxUploadBytes,
      files: env.MAX_UPLOAD_FILES,
      fields: 20,
      fieldSize: 2048,
      fieldNameSize: 100,
      parts: env.MAX_UPLOAD_FILES + 20
    },
    // Reject wrong extensions before the bytes are written to disk.
    fileFilter: (req, file, cb) => {
      file.originalname = decodeOriginalName(file.originalname);
      const ext = path.extname(file.originalname).toLowerCase();
      if (!rule.extensions.has(ext)) {
        return cb(badRequest(`"${file.originalname}" is not a supported ${labelOf(kind)} file.`, "INVALID_EXTENSION"));
      }
      // Without LibreOffice a .doc can never be converted: refuse it before it is stored.
      if (kind === "word" && ext === ".doc" && !legacyDocSupported()) return cb(docNotSupported());
      cb(null, true);
    }
  });
}

async function cleanupFiles(files) {
  await Promise.all(
    (files || [])
      .filter(file => file?.path)
      .map(file => fs.promises.unlink(file.path).catch(() => {}))
  );
}

let fileTypeModule;
async function detectMime(filePath) {
  fileTypeModule ||= await import("file-type");
  const result = await fileTypeModule.fileTypeFromFile(filePath);
  return result?.mime;
}

// file-type may report a DOCX written by some tools as a generic ZIP; confirm the
// mandatory Word part exists (ZIP entry names are stored uncompressed).
async function zipContainsWordDocument(filePath) {
  const bytes = await fs.promises.readFile(filePath);
  return bytes.includes(Buffer.from("word/document.xml"));
}

async function validateOneFile(file, kind) {
  const rule = KINDS[kind];
  if (!file.size) throw badRequest(`"${file.originalname}" is empty.`, "EMPTY_FILE");

  let mime;
  try {
    mime = await detectMime(file.path);
    if (kind === "word" && mime === "application/zip" && await zipContainsWordDocument(file.path)) {
      mime = DOCX_MIME;
    }
  } catch (err) {
    // The stored upload could not be read (P28-01): a server-side failure. Anything
    // else the detector throws is left as it was.
    throw isFileSystemError(err) ? processingFailed(err, "detectFileType") : err;
  }

  // No fallback to the browser-supplied MIME type: it is attacker-controlled.
  if (!mime || !rule.mimes.has(mime)) {
    throw badRequest(`"${file.originalname}" is not a valid ${labelOf(kind)} file.`, "INVALID_FILE_TYPE");
  }
  // A legacy .doc under a .docx name: refused here, before any processing.
  if (kind === "word" && mime === DOC_MIME && !legacyDocSupported()) throw docNotSupported();
  file.detectedMime = mime;
}

function validateUploadedFiles(kind, { min = 1, max = env.MAX_UPLOAD_FILES } = {}) {
  return async (req, res, next) => {
    const files = req.files
      ? (Array.isArray(req.files) ? req.files : Object.values(req.files).flat())
      : (req.file ? [req.file] : []);
    req.uploadedFiles = files;

    try {
      if (files.length < min) {
        throw badRequest(min > 1 ? `Upload at least ${min} files.` : "No file uploaded.", min > 1 ? "NOT_ENOUGH_FILES" : "NO_FILE");
      }
      if (files.length > max) throw badRequest(`Upload at most ${max} files.`, "TOO_MANY_FILES");

      const total = files.reduce((sum, file) => sum + file.size, 0);
      if (total > env.maxTotalUploadBytes) {
        throw new HttpError(413, `Files are too large together. The limit is ${env.MAX_TOTAL_UPLOAD_MB} MB per task.`, "TOTAL_TOO_LARGE");
      }

      for (const file of files) await validateOneFile(file, kind);
      next();
    } catch (err) {
      await cleanupFiles(files);
      next(err);
    }
  };
}

module.exports = {
  uploadRoot,
  ownerIdentityReady,
  uploadsBase,
  instanceId,
  createUpload,
  classifyUploadError,
  cleanupFiles,
  validateUploadedFiles,
  KINDS
};
