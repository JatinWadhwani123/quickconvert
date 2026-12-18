const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const mammoth = require("mammoth");

const engines = require("../../utils/engines");
const { unprocessable } = require("../../utils/httpError");
const { docNotSupported } = require("../../utils/wordSupport");
const { assertDocxBounded } = require("../../utils/zipSafety");
const { baseName, writeOutput, tempOutputPath } = require("./common");
const { renderHtmlToPdf } = require("./docxRenderer");

const DOC_MIME = "application/x-cfb";

const MAX_IMAGE_REFERENCES = 500; // <img> occurrences mammoth may emit
const MAX_UNIQUE_IMAGES = 150;    // distinct pictures kept in memory
const MAX_HTML_CHARS = 40_000_000;

// mammoth normally inlines every picture occurrence as a base64 data URI, so one
// picture repeated 80 times becomes 80 copies. This keeps each distinct picture
// once and hands the renderer a short reference instead.
function createImageStore() {
  const byHash = new Map();
  const images = new Map();
  let references = 0;
  const converter = mammoth.images.imgElement(async image => {
    references += 1;
    if (references > MAX_IMAGE_REFERENCES) return { src: "" };
    let buffer;
    try {
      buffer = await image.read();
    } catch {
      return { src: "qcimg:unreadable" };
    }
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    let id = byHash.get(hash);
    if (!id) {
      if (byHash.size >= MAX_UNIQUE_IMAGES) return { src: "" };
      id = `qcimg:${byHash.size + 1}`;
      byHash.set(hash, id);
      images.set(id, { buffer, contentType: image.contentType });
    }
    return { src: id };
  });
  return { converter, images };
}

// High-fidelity path: LibreOffice headless, with a private profile per conversion
// (LibreOffice is not safe to run concurrently on one shared profile).
async function convertWithLibreOffice(input, workDir) {
  const soffice = engines.sofficePath();
  if (!soffice) return null;

  // Inside the job's own directory, so it is removed with the job even if the
  // worker is terminated mid-conversion.
  const jobDir = await fs.promises.mkdtemp(path.join(workDir, "lo-"));
  const ext = input.detectedMime === DOC_MIME ? ".doc" : ".docx";
  const source = path.join(jobDir, `input${ext}`);
  try {
    await fs.promises.copyFile(input.path, source);
    await engines.run(soffice, [
      `-env:UserInstallation=${pathToFileURL(path.join(jobDir, "profile")).href}`,
      "--headless", "--norestore", "--nolockcheck", "--nodefault",
      "--convert-to", "pdf", "--outdir", jobDir, source
    ], { timeoutMs: 80_000, cwd: jobDir });
    const produced = path.join(jobDir, "input.pdf");
    const out = tempOutputPath(workDir, ".pdf");
    await fs.promises.copyFile(produced, out);
    return out;
  } catch {
    return null;
  } finally {
    await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function wordToPdf({ inputs: [input], workDir }) {
  const filename = `${baseName(input.originalName, "document")}.pdf`;
  const isDoc = input.detectedMime === DOC_MIME;
  const bytes = await fs.promises.readFile(input.path);
  // Reject ZIP bombs before LibreOffice or mammoth inflate anything.
  if (!isDoc) await assertDocxBounded(bytes);

  const libreOutput = await convertWithLibreOffice(input, workDir);
  if (libreOutput) {
    return { path: libreOutput, filename, contentType: "application/pdf", stats: { engine: "libreoffice" } };
  }

  // Normally refused at upload already (middleware/upload.js); kept as a safeguard.
  if (isDoc) throw docNotSupported();

  const store = createImageStore();
  let html;
  try {
    ({ value: html } = await mammoth.convertToHtml({ buffer: bytes }, { convertImage: store.converter }));
  } catch {
    throw unprocessable("The Word document could not be read. It may be damaged.", "INVALID_DOCX");
  }
  if ((html || "").length > MAX_HTML_CHARS) {
    throw unprocessable("This Word document is too large or complex to convert. Split it into smaller documents and try again.", "DOCX_TOO_COMPLEX");
  }

  // Stage 6.5: mammoth ends every footnote and endnote with a link back to the text, "↑", which
  // the fonts cannot draw: it became "?" and was counted as emoji or CJK text. Only that link is
  // removed; an "↑" typed in the document is left as it is.
  html = (html || "").replace(/ ?<a href="#(?:footnote|endnote)-ref-[^"]*">↑<\/a>/g, "");

  const rendered = await renderHtmlToPdf(html || "", { images: store.images });
  const notices = [];
  if (rendered.replacedChars) notices.push(`${rendered.replacedChars} character(s) such as emoji or Chinese/Japanese/Korean text could not be drawn and were replaced with "?".`);
  if (rendered.skippedImages) notices.push(`${rendered.skippedImages} image(s) in an unsupported format were skipped.`);
  if (rendered.largeImages) notices.push(`${rendered.largeImages} image(s) were too large or too many to include and were skipped.`);

  return {
    path: await writeOutput(workDir, ".pdf", rendered.bytes),
    filename,
    contentType: "application/pdf",
    notice: notices.join(" ") || undefined,
    stats: { engine: "builtin" }
  };
}

module.exports = { wordToPdf };
