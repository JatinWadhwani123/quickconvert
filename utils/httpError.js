const path = require("path");

class HttpError extends Error {
  constructor(status, message, code = "REQUEST_FAILED", extra = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const badRequest = (message, code = "BAD_REQUEST") => new HttpError(400, message, code);
const unauthorized = (message = "Please log in again.", code = "UNAUTHORIZED") => new HttpError(401, message, code);
const forbidden = (message, code = "FORBIDDEN") => new HttpError(403, message, code);
const notFound = (message = "Not found.", code = "NOT_FOUND") => new HttpError(404, message, code);
const unprocessable = (message, code = "UNPROCESSABLE") => new HttpError(422, message, code);
const unavailable = (message, code = "SERVICE_UNAVAILABLE", retryAfter) =>
  new HttpError(503, message, code, retryAfter ? { retryAfter } : {});

// Plain objects cross the worker_threads boundary; rebuild HttpErrors from them.
// `detail` holds internal diagnostics (see processors/image.js). It only travels
// worker → main thread for logging; the error handler never puts it in a response.
// A plain Error keeps its diagnostic fields (code, errno, syscall, path, cause), so
// the main thread logs the same failure the worker saw (P28-01).
const PLAIN_FIELDS = ["code", "errno", "syscall", "path"];
const primitive = value => ["string", "number", "boolean"].includes(typeof value);

// Text that can always cross a worker boundary (P28-01 R1/R2): strings unchanged;
// anything else (a number, object, symbol, function) converted with String(); a
// value whose conversion throws becomes a fixed placeholder instead.
const UNPRINTABLE = "[unprintable]";
function toText(value) {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return UNPRINTABLE;
  }
}
// Absent (undefined / null) stays absent; anything else becomes text.
const optionalText = value => (value === undefined || value === null ? undefined : toText(value));
// Reads a property of a foreign object; a getter that throws reads as absent.
function readField(obj, key) {
  try {
    return obj?.[key];
  } catch {
    return undefined;
  }
}

function serializeCause(cause, depth = 0) {
  if (!cause || typeof cause !== "object" || depth > 2) return primitive(cause) ? { message: String(cause) } : undefined;
  const data = { name: optionalText(readField(cause, "name")), message: optionalText(readField(cause, "message")) };
  for (const key of PLAIN_FIELDS) {
    const value = readField(cause, key);
    if (primitive(value)) data[key] = value;
  }
  const inner = serializeCause(readField(cause, "cause"), depth + 1);
  if (inner) data.cause = inner;
  return data;
}

function serializeError(err) {
  if (err instanceof HttpError) {
    const data = { isHttpError: true, status: err.status, message: err.message, code: err.code };
    if (err.detail) data.detail = err.detail;
    return data;
  }
  // Read like the causes (R1): a name or message that is not text, a value that
  // cannot be converted, or a .stack that throws when formatted must not make this
  // throw, or the reply un-clonable: either would crash the worker (P28-01).
  const data = {
    isHttpError: false,
    message: optionalText(readField(err, "message")) || toText(err),
    name: optionalText(readField(err, "name")),
    stack: optionalText(readField(err, "stack"))
  };
  for (const key of PLAIN_FIELDS) {
    const value = readField(err, key);
    if (primitive(value)) data[key] = value;
  }
  const cause = serializeCause(readField(err, "cause"));
  if (cause) data.cause = cause;
  return data;
}

function deserializeCause(data) {
  const err = new Error(data.message);
  if (data.name) err.name = data.name;
  for (const key of PLAIN_FIELDS) if (data[key] !== undefined) err[key] = data[key];
  if (data.cause) err.cause = deserializeCause(data.cause);
  return err;
}

function deserializeError(data) {
  if (data?.isHttpError) return new HttpError(data.status, data.message, data.code, data.detail ? { detail: data.detail } : {});
  const err = new Error(data?.message || "Processing failed");
  err.name = data?.name || "Error";
  if (data?.stack) err.stack = data.stack;
  for (const key of PLAIN_FIELDS) if (data?.[key] !== undefined) err[key] = data[key];
  if (data?.cause) err.cause = deserializeCause(data.cause);
  return err;
}

/* ---------------------------------------- unexpected internal failures (P28-01) */

const APP_ROOT = path.join(__dirname, "..");
// Local install paths are shortened in diagnostics so logs don't depend on them.
function redact(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const root of new Set([APP_ROOT, APP_ROOT.replace(/\\/g, "/")])) out = out.split(root).join("<app>");
  return out;
}

// Internal diagnostics for the server log only (never a response): the failing
// operation and the error's own metadata, with the app folder shortened.
function failureDetail(err, operation) {
  const detail = {
    operation,
    name: optionalText(readField(err, "name")),
    message: redact(optionalText(readField(err, "message")) || toText(err))
  };
  if (typeof err?.code === "string" || typeof err?.code === "number") detail.code = err.code;
  if (typeof err?.errno === "number") detail.errno = err.errno;
  if (typeof err?.syscall === "string") detail.syscall = err.syscall;
  if (typeof err?.path === "string") detail.path = redact(err.path);
  const cause = serializeCause(err?.cause);
  if (cause) detail.cause = JSON.parse(redact(JSON.stringify(cause)));
  // Reading .stack formats it on first access (Error.prototype.toString), which
  // throws for an error whose name is a Symbol: read it like the other fields.
  const stack = optionalText(readField(err, "stack"));
  if (stack) detail.stack = redact(stack);
  return detail;
}

// An unexpected server-side failure (file system, a module that cannot load, ...):
// 500 PROCESSING_FAILED with a fixed, generic message. HttpErrors (intentional
// client and service errors) pass through unchanged.
function processingFailed(err, operation) {
  if (err instanceof HttpError) return err;
  return new HttpError(500, "Processing failed unexpectedly. Please try again.", "PROCESSING_FAILED",
    { detail: failureDetail(err, operation) });
}

// Errors of the local file system carry a syscall (open, stat, mkdtemp, write, ...).
// Network errors of the request itself (a client that went away) are not ours to
// report as a processing failure, so they are left as they are.
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ECANCELED"]);
function isFileSystemError(err) {
  return !(err instanceof HttpError) && typeof err?.syscall === "string" && !NETWORK_CODES.has(err.code);
}

module.exports = {
  HttpError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  unprocessable,
  unavailable,
  serializeError,
  deserializeError,
  processingFailed,
  isFileSystemError
};
