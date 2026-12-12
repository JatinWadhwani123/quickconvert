const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { PDFDocument, EncryptedPDFError } = require("pdf-lib");

const { HttpError, badRequest, unprocessable } = require("../../utils/httpError");
const { withPdfLibGuard } = require("../../utils/pdfSafety");

const MAX_PDF_PAGES = 2000;

function baseName(originalName, fallback = "file") {
  const base = path.parse(String(originalName || "")).name
    .normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}._ -]+/gu, "")
    .replace(/\s+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 60);
  return base || fallback;
}

function tempOutputPath(dir, ext) {
  return path.join(dir, `out-${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`);
}

async function writeOutput(dir, ext, bytes) {
  const outputPath = tempOutputPath(dir, ext);
  await fs.promises.writeFile(outputPath, bytes);
  return outputPath;
}

// Loads a PDF and turns library failures into user-facing 4xx errors. Loading runs
// under the pdf-lib decode guard: object/xref streams are decompressed during
// parsing, which is where a small "decompression bomb" PDF would explode.
async function loadPdf(bytes, { label = "PDF" } = {}) {
  let pdf;
  try {
    pdf = await withPdfLibGuard(async () => {
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
      doc.getPageCount(); // a broken page tree only fails here
      return doc;
    });
  } catch (err) {
    if (err instanceof HttpError && err.code === "PDF_TOO_COMPLEX") throw err;
    if (err instanceof EncryptedPDFError || /encrypt/i.test(err?.message || "")) {
      throw new HttpError(400, `${label} is password-protected. Remove the password and try again.`, "PDF_ENCRYPTED");
    }
    throw unprocessable(`${label} could not be read. It may be damaged or not a real PDF.`, "INVALID_PDF");
  }
  const pageCount = pdf.getPageCount();
  if (pageCount === 0) throw unprocessable(`${label} has no pages.`, "EMPTY_PDF");
  if (pageCount > MAX_PDF_PAGES) {
    throw badRequest(`${label} has ${pageCount} pages. The limit is ${MAX_PDF_PAGES}.`, "TOO_MANY_PAGES");
  }
  return pdf;
}

module.exports = {
  MAX_PDF_PAGES,
  baseName,
  tempOutputPath,
  writeOutput,
  loadPdf
};
