// Legacy Word (.doc) support. Only LibreOffice can convert .doc files, and the
// production runtime does not include it (Phase 4, Stage 4.0), so .doc is accepted
// only where LibreOffice is actually installed. The upload check (middleware/upload.js)
// refuses it before anything is processed; the Word processor keeps the same check.
const engines = require("./engines");
const { HttpError } = require("./httpError");

const DOC_NOT_SUPPORTED_MESSAGE =
  "Old .doc files need an engine this server does not have yet. Open the file in Word or Google Docs, save it as .docx, and try again.";

// Read on every call (the engine lookup itself is cached per process).
function legacyDocSupported() {
  return Boolean(engines.sofficePath());
}

function docNotSupported() {
  return new HttpError(415, DOC_NOT_SUPPORTED_MESSAGE, "DOC_NOT_SUPPORTED");
}

module.exports = { legacyDocSupported, docNotSupported, DOC_NOT_SUPPORTED_MESSAGE };
