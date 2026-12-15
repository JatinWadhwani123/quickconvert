const path = require("path");

const multer = require("multer");

const env = require("../config/env");
const { HttpError } = require("../utils/httpError");

const NOT_FOUND_PAGE = path.join(__dirname, "..", "public", "pages", "404.html");
// Self-contained page for server errors on page loads (no scripts, analytics or ads).
const ERROR_PAGE = path.join(__dirname, "..", "views", "error.html");

// A browser loading a page (not an API call or a script's fetch for JSON).
const wantsHtml = req => req.method === "GET" && req.accepts(["html", "json"]) === "html" && !req.path.startsWith("/api/");

function sendError(res, status, code, message, extra = {}) {
  // "msg" is kept as an alias for pages cached before the response format was unified.
  return res.status(status).json({ error: { code, message, ...extra }, msg: message });
}

// Server errors (5xx) on a page load: the error page instead of a JSON body. Never
// cached and never indexed. API requests keep their JSON errors.
function sendServerError(req, res, status, code, message) {
  if (!wantsHtml(req)) return sendError(res, status, code, message);
  res.status(status).set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  return res.sendFile(ERROR_PAGE, err => {
    if (err && !res.headersSent) sendError(res, status, code, message);
  });
}

function notFoundHandler(req, res) {
  if (wantsHtml(req)) {
    res.status(404).set("X-Robots-Tag", "noindex");
    return res.sendFile(NOT_FOUND_PAGE);
  }
  return sendError(res, 404, "NOT_FOUND", "The requested resource was not found.");
}

const MULTER_MESSAGES = {
  LIMIT_FILE_SIZE: () => [413, `File is too large. The limit is ${env.MAX_UPLOAD_MB} MB per file.`],
  LIMIT_FILE_COUNT: () => [400, `Too many files. Upload at most ${env.MAX_UPLOAD_FILES}.`],
  LIMIT_UNEXPECTED_FILE: () => [400, "Unexpected file field. Please use the upload button on the page."],
  LIMIT_PART_COUNT: () => [400, "Too many form fields."],
  LIMIT_FIELD_COUNT: () => [400, "Too many form fields."],
  LIMIT_FIELD_VALUE: () => [400, "A form field is too long."],
  LIMIT_FIELD_KEY: () => [400, "A form field name is too long."]
};

function errorHandler(err, req, res, next) {
  // Stage 4.2b: the client has disconnected (e.g. Cancel during the upload). Nothing can
  // be sent, and it is not a server fault: multer and the upload checks have already
  // removed the partial files. Log it quietly instead of as an unhandled error.
  if (res.destroyed || req.socket?.destroyed) {
    req.log?.info({ code: err?.code, message: err?.message }, "Client disconnected before the request finished");
    return;
  }
  if (res.headersSent) {
    req.log?.warn({ err }, "Error after response started");
    return res.destroy();
  }

  if (err instanceof multer.MulterError) {
    const [status, message] = (MULTER_MESSAGES[err.code] || (() => [400, "Upload failed. Please check your file and try again."]))();
    return sendError(res, status, err.code, message);
  }

  if (err instanceof HttpError) {
    if (err.retryAfter) res.set("Retry-After", String(err.retryAfter));
    if (err.detail) {
      // Internal diagnostics of a classified processing error: logged, never sent.
      const level = err.status >= 500 ? "error" : "warn";
      if (req.log) req.log[level]({ code: err.code, detail: err.detail }, "File processing error");
      else if (level === "error") console.error(`File processing error ${err.code}:`, JSON.stringify(err.detail));
    } else if (err.status >= 500) {
      req.log?.warn({ code: err.code }, err.message);
    }
    // Only status, code and the fixed user-facing message reach the client.
    if (err.status >= 500) return sendServerError(req, res, err.status, err.code, err.message);
    return sendError(res, err.status, err.code, err.message);
  }

  // Express body-parser errors (malformed JSON, oversized body).
  if (err?.type === "entity.parse.failed") return sendError(res, 400, "INVALID_JSON", "Request body is not valid JSON.");
  if (err?.type === "entity.too.large") return sendError(res, 413, "BODY_TOO_LARGE", "Request body is too large.");

  // Mongoose: malformed ObjectId and similar casting problems are client errors.
  if (err?.name === "CastError") return sendError(res, 400, "INVALID_ID", "Invalid identifier.");

  req.log?.error({ err }, "Unhandled request error");
  if (!req.log) console.error(err);
  // Stage 8.2: tell the owner (never waits, never throws; no visitor data is sent).
  req.app?.locals?.alerts?.alert("UNHANDLED_ERROR", {
    errorName: err?.name, code: err?.code, status: 500, route: req.originalUrl, requestId: req.id
  }).catch?.(() => {});

  // Never leak internal messages, stack traces or file paths to clients.
  return sendServerError(req, res, 500, "INTERNAL_SERVER_ERROR", "Something went wrong. Please try again.");
}

module.exports = {
  notFoundHandler,
  errorHandler,
  sendError
};
