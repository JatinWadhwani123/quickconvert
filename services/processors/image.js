const fs = require("fs");
const path = require("path");

const sharp = require("sharp");
const { PDFDocument } = require("pdf-lib");

const { HttpError, badRequest } = require("../../utils/httpError");
const { baseName, writeOutput } = require("./common");

// Decompression-bomb guard: refuse images that would decode to more than ~60 MP.
const MAX_INPUT_PIXELS = 60_000_000;
const MAX_OUTPUT_PIXELS = 40_000_000;

sharp.cache(false);
sharp.concurrency(1);

const FORMAT_INFO = {
  jpeg: { ext: ".jpg", mime: "image/jpeg" },
  png: { ext: ".png", mime: "image/png" },
  webp: { ext: ".webp", mime: "image/webp" }
};

function openImage(input) {
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" });
}

/* ------------------------------------------------- error classification */

// sharp/libvips messages that mean the file itself is malformed. Only these become
// a 422: each one was observed for truncated or garbage JPEG, PNG and WebP files
// (PHASE_2_8_REPORT.md §11). Anything not recognised stays a 500, so a genuine
// server-side failure is never reported to the user as "your image is damaged".
const MALFORMED_IMAGE = [
  /has corrupt header/i,                          // "Input file has corrupt header: ..." (any format)
  /VipsJpeg: premature end of JPEG/i,             // truncated JPEG
  /VipsJpeg: JPEG datastream contains no image/i, // JPEG markers without image data
  /vipspng: libpng read error/i,                  // truncated or corrupt PNG
  /webp: unable to parse image/i,                 // truncated or corrupt WebP
  /contains unsupported image format/i            // not decodable at all
];
const PIXEL_LIMIT = /exceeds pixel limit/i;
// libvips allocation failures (not reproducible locally; matched by wording).
const OUT_OF_MEMORY = [/out of memory/i, /vips_malloc/i, /memory allocation/i, /cannot allocate/i];
// sharp's own "file not found" message, which includes the full local path.
const INPUT_MISSING = /^Input file is missing/i;

const APP_ROOT = path.join(__dirname, "..", "..");

// Internal diagnostics only: logged by the error handler, never sent to clients.
// Local paths are shortened so logs don't depend on the install directory.
function redact(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const root of new Set([APP_ROOT, APP_ROOT.replace(/\\/g, "/")])) out = out.split(root).join("<app>");
  return out;
}

function diagnostics(err, operation) {
  return {
    operation,
    name: err?.name,
    message: redact(err?.message || String(err)),
    code: typeof err?.code === "string" ? err.code : undefined,
    syscall: err?.syscall,
    stack: redact(err?.stack)
  };
}

function processingFailed(err, operation) {
  return new HttpError(500, "Processing failed unexpectedly. Please try again.", "PROCESSING_FAILED",
    { detail: diagnostics(err, operation) });
}

// Maps an error from sharp/libvips or the file system to a user-facing HttpError.
function classifyImageError(err, operation) {
  if (err instanceof HttpError) return err;
  const message = String(err?.message || "");
  const detail = diagnostics(err, operation);
  // File-system errors (ENOENT, EBUSY, EPERM, ENOSPC, EMFILE, ...) are our problem, not the file's.
  if ((typeof err?.code === "string" && /^E[A-Z0-9]+$/.test(err.code)) || err?.syscall || INPUT_MISSING.test(message)) {
    return processingFailed(err, operation);
  }
  if (PIXEL_LIMIT.test(message)) {
    return new HttpError(400, "Image dimensions are too large to process.", "IMAGE_TOO_LARGE", { detail });
  }
  if (OUT_OF_MEMORY.some(pattern => pattern.test(message))) {
    return new HttpError(422,
      "This file needs more memory to process than QuickConvert allows. It may be damaged, deliberately malformed, or simply too complex.",
      "FILE_TOO_COMPLEX", { detail });
  }
  if (MALFORMED_IMAGE.some(pattern => pattern.test(message))) {
    return new HttpError(422, "The image could not be read. It may be damaged or incomplete.", "INVALID_IMAGE", { detail });
  }
  return processingFailed(err, operation);
}

// Runs a processing step and converts whatever it throws with classifyImageError.
async function guarded(operation, step) {
  try {
    return await step();
  } catch (err) {
    throw classifyImageError(err, operation);
  }
}

// sharp reports a directory (and some other non-files) exactly like an undecodable
// image ("Input file contains unsupported image format"), so check the path first:
// anything that is not a regular file is a server-side problem, never the user's image.
async function assertRegularFile(filePath) {
  const stats = await fs.promises.stat(filePath); // ENOENT, EACCES, ... keep their code
  if (!stats.isFile()) {
    throw Object.assign(new Error("Input path is not a regular file"), { code: "ENOTREG", syscall: "stat" });
  }
}

async function readMetadata(filePath) {
  return guarded("readMetadata", async () => {
    await assertRegularFile(filePath);
    return openImage(filePath).metadata();
  });
}

function sourceFormat(metadata) {
  if (metadata.format === "jpeg" || metadata.format === "jpg") return "jpeg";
  if (metadata.format === "png") return "png";
  if (metadata.format === "webp") return "webp";
  throw badRequest("Supported image formats are JPG, PNG and WebP.", "UNSUPPORTED_IMAGE");
}

function encode(pipeline, format, quality, hasAlpha) {
  if (format === "jpeg") {
    // JPEG has no alpha channel: composite onto white instead of the default black.
    if (hasAlpha) pipeline = pipeline.flatten({ background: "#ffffff" });
    return pipeline.jpeg({ quality, mozjpeg: true });
  }
  if (format === "png") {
    return pipeline.png({ compressionLevel: 9, palette: true, quality, effort: 8 });
  }
  return pipeline.webp({ quality, effort: 5 });
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isInteger(number) || number < min || number > max) return null;
  return number;
}

// Every step (decode, encode, file reads and writes) is classified, so a damaged
// image gets a 422 and a server-side failure a 500 PROCESSING_FAILED, never the
// error handler's generic fallback.
function compressImage(payload) {
  return guarded("compressImage", () => compressImageUnguarded(payload));
}

function resizeImage(payload) {
  return guarded("resizeImage", () => resizeImageUnguarded(payload));
}

async function compressImageUnguarded({ inputs: [input], options, workDir }) {
  const metadata = await readMetadata(input.path);
  const inFormat = sourceFormat(metadata);
  const quality = clampInt(options.quality, 10, 95, 70);
  if (quality === null) throw badRequest("Quality must be a whole number between 10 and 95.", "INVALID_QUALITY");

  const requested = String(options.format || "keep").toLowerCase();
  const outFormat = requested === "keep" ? inFormat : requested === "jpg" ? "jpeg" : requested;
  if (!FORMAT_INFO[outFormat]) throw badRequest("Output format must be keep, jpeg, png or webp.", "INVALID_FORMAT");

  const output = await encode(openImage(input.path).rotate(), outFormat, quality, metadata.hasAlpha).toBuffer();
  // The route passes the stored upload's size (multer); stat only when it is missing.
  const inputSize = Number.isInteger(input.size) ? input.size : (await fs.promises.stat(input.path)).size;
  const info = FORMAT_INFO[outFormat];
  const name = `${baseName(input.originalName, "image")}-compressed${info.ext}`;

  // Never hand back a "compressed" file that is bigger than the original.
  if (outFormat === inFormat && output.length >= inputSize) {
    return {
      path: await writeOutput(workDir, info.ext, await fs.promises.readFile(input.path)),
      filename: name,
      contentType: info.mime,
      notice: "This image is already well optimized. The original file was returned unchanged.",
      stats: { inputBytes: inputSize, outputBytes: inputSize }
    };
  }

  return {
    path: await writeOutput(workDir, info.ext, output),
    filename: name,
    contentType: info.mime,
    stats: { inputBytes: inputSize, outputBytes: output.length }
  };
}

async function resizeImageUnguarded({ inputs: [input], options, workDir }) {
  const metadata = await readMetadata(input.path);
  const inFormat = sourceFormat(metadata);
  const mode = String(options.mode || "fit").toLowerCase();

  // EXIF orientation swaps the visible width/height.
  const rotated = (metadata.orientation || 1) >= 5;
  const srcWidth = rotated ? metadata.height : metadata.width;
  const srcHeight = rotated ? metadata.width : metadata.height;

  let width;
  let height;
  let fit;

  if (mode === "percent") {
    const percent = clampInt(options.percent, 1, 400, null);
    if (!percent) throw badRequest("Percentage must be a whole number between 1 and 400.", "INVALID_DIMENSIONS");
    width = Math.max(1, Math.round(srcWidth * percent / 100));
    height = Math.max(1, Math.round(srcHeight * percent / 100));
    fit = "fill";
  } else if (["fit", "exact", "cover"].includes(mode)) {
    width = clampInt(options.width, 1, 10000, undefined);
    height = clampInt(options.height, 1, 10000, undefined);
    if (width === null || height === null) {
      throw badRequest("Width and height must be whole numbers between 1 and 10000.", "INVALID_DIMENSIONS");
    }
    if (!width && !height) throw badRequest("Enter a width, a height, or both.", "INVALID_DIMENSIONS");
    if (mode !== "fit" && (!width || !height)) {
      throw badRequest("Exact and crop modes need both width and height.", "INVALID_DIMENSIONS");
    }
    fit = { fit: "inside", exact: "fill", cover: "cover" }[mode];
  } else {
    throw badRequest("Resize mode must be fit, exact, cover or percent.", "INVALID_MODE");
  }

  const expectedPixels = (width || Math.round(srcWidth * height / srcHeight)) *
    (height || Math.round(srcHeight * width / srcWidth));
  if (expectedPixels > MAX_OUTPUT_PIXELS) {
    throw badRequest("The requested size is too large. Keep it under 40 megapixels.", "DIMENSIONS_OUT_OF_RANGE");
  }

  const pipeline = openImage(input.path).rotate().resize({ width, height, fit, withoutEnlargement: false });
  const output = await encode(pipeline, inFormat, inFormat === "jpeg" ? 88 : 90, false).toBuffer({ resolveWithObject: true });
  const info = FORMAT_INFO[inFormat];

  return {
    path: await writeOutput(workDir, info.ext, output.data),
    filename: `${baseName(input.originalName, "image")}-${output.info.width}x${output.info.height}${info.ext}`,
    contentType: info.mime,
    stats: { width: output.info.width, height: output.info.height }
  };
}

const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792]
};
const MARGINS = { none: 0, small: 20, large: 40 };

// P28-01b: a full decode at reduced scale. libjpeg still reads every compressed
// block (including every scan of a progressive JPEG), so a file that ends early
// fails with "premature end of JPEG image"; at 1/8 scale the decoded pixels stay
// tiny. Mid-file corruption that libjpeg only warns about is not caught
// (failOn: "error", as in the other image tools).
const VALIDATION_SIZE = 64;
async function assertJpegDecodes(bytes) {
  await openImage(bytes)
    .resize(VALIDATION_SIZE, VALIDATION_SIZE, { fit: "inside", withoutEnlargement: true })
    .raw()
    .toBuffer();
}

// Returns bytes pdf-lib can embed directly, normalising orientation, colour space and format.
async function toEmbeddable(filePath) {
  const metadata = await readMetadata(filePath);
  sourceFormat(metadata);
  const needsRotation = (metadata.orientation || 1) !== 1;

  if (metadata.format === "jpeg" && !needsRotation && metadata.space !== "cmyk") {
    // These original bytes go into the PDF undecoded (pdf-lib reads only the header),
    // so check them first. The exact buffer that was checked is the one embedded.
    const bytes = await fs.promises.readFile(filePath);
    await assertJpegDecodes(bytes);
    return { kind: "jpg", bytes };
  }
  const pipeline = openImage(filePath).rotate().toColourspace("srgb");
  if (metadata.hasAlpha || metadata.format === "png") {
    return { kind: "png", bytes: await pipeline.png().toBuffer() };
  }
  return { kind: "jpg", bytes: await pipeline.jpeg({ quality: 92 }).toBuffer() };
}

// Same classification as Compress and Resize: damaged image → 422 INVALID_IMAGE,
// file-system or unknown failure → 500 PROCESSING_FAILED, diagnostics server-side.
function imagesToPdf(payload) {
  return guarded("imagesToPdf", () => imagesToPdfUnguarded(payload));
}

async function imagesToPdfUnguarded({ inputs, options, workDir }) {
  if (!inputs.length) throw badRequest("Upload at least one image.", "NO_FILE");

  const pageSize = String(options.pageSize || "fit").toLowerCase();
  const orientation = String(options.orientation || "auto").toLowerCase();
  const margin = MARGINS[String(options.margin || "none").toLowerCase()];
  if (pageSize !== "fit" && !PAGE_SIZES[pageSize]) throw badRequest("Page size must be fit, a4 or letter.", "INVALID_OPTION");
  if (!["auto", "portrait", "landscape"].includes(orientation)) throw badRequest("Invalid orientation.", "INVALID_OPTION");
  if (margin === undefined) throw badRequest("Margin must be none, small or large.", "INVALID_OPTION");

  const pdfDoc = await PDFDocument.create();

  for (const input of inputs) {
    const { kind, bytes } = await toEmbeddable(input.path);
    const image = kind === "png" ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);

    if (pageSize === "fit") {
      const page = pdfDoc.addPage([image.width + margin * 2, image.height + margin * 2]);
      page.drawImage(image, { x: margin, y: margin, width: image.width, height: image.height });
      continue;
    }

    let [pageW, pageH] = PAGE_SIZES[pageSize];
    const landscape = orientation === "landscape" || (orientation === "auto" && image.width > image.height);
    if (landscape) [pageW, pageH] = [pageH, pageW];

    // Scale the image to fit inside the printable area and centre it.
    const maxW = pageW - margin * 2;
    const maxH = pageH - margin * 2;
    const scale = Math.min(maxW / image.width, maxH / image.height);
    const drawW = image.width * scale;
    const drawH = image.height * scale;

    const page = pdfDoc.addPage([pageW, pageH]);
    page.drawImage(image, { x: (pageW - drawW) / 2, y: (pageH - drawH) / 2, width: drawW, height: drawH });
  }

  const bytes = await pdfDoc.save({ useObjectStreams: true });
  const name = inputs.length === 1 ? baseName(inputs[0].originalName, "images") : "images";
  return {
    path: await writeOutput(workDir, ".pdf", bytes),
    filename: `${name}.pdf`,
    contentType: "application/pdf"
  };
}

module.exports = {
  compressImage,
  resizeImage,
  imagesToPdf,
  classifyImageError,
  MAX_INPUT_PIXELS
};
