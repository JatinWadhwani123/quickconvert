const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const sharp = require("sharp");
const {
  PDFDocument, PDFName, PDFRawStream, PDFArray, PDFNumber, PDFBool, PDFRef
} = require("pdf-lib");

const { badRequest, unprocessable } = require("../../utils/httpError");
const { writeZipFromFiles } = require("../../utils/zip");
const engines = require("../../utils/engines");
const { parsePageGroups, parsePageSelection } = require("../../utils/pdfPages");
const { baseName, writeOutput, tempOutputPath, loadPdf, MAX_PDF_PAGES } = require("./common");
const { assertPdfStreamsBounded } = require("../../utils/pdfSafety");

sharp.cache(false);
sharp.concurrency(1);

const MAX_SPLIT_OUTPUTS = 500;
const MAX_MERGED_PAGES = 3000;
// Split may repeat pages (overlapping ranges), but the parts together may hold at
// most max(2 × pages, pages + 100) pages, and the files it writes are bounded in
// total size.
const SPLIT_LIMITS = {
  pageFactor: 2,
  extraPages: 100,
  maxOutputPages: 4000,
  maxOutputBytes: 250 * 1024 * 1024
};

/* ---------------------------------------------------------------- compress */

const LEVELS = {
  low: { maxDim: 2400, quality: 82, gs: "/printer" },
  recommended: { maxDim: 1800, quality: 68, gs: "/ebook" },
  extreme: { maxDim: 1200, quality: 50, gs: "/screen" }
};

const N = name => PDFName.of(name);

function single(value) {
  if (value instanceof PDFArray) return value.size() === 1 ? value.get(0) : null;
  return value;
}

// Returns 1 (gray) or 3 (RGB) for colour spaces we can safely re-encode, else null.
function componentsOf(colorSpace, context) {
  const cs = colorSpace instanceof PDFRef ? context.lookup(colorSpace) : colorSpace;
  if (cs === N("DeviceRGB")) return 3;
  if (cs === N("DeviceGray")) return 1;
  if (cs instanceof PDFArray && cs.get(0) === N("ICCBased")) {
    const icc = context.lookup(cs.get(1));
    const n = icc?.dict?.lookup(N("N"));
    const count = n instanceof PDFNumber ? n.asNumber() : null;
    return count === 1 || count === 3 ? count : null;
  }
  return null; // CMYK, Indexed, Separation, DeviceN, Lab: left untouched
}

// Resource limits for re-encoding images. A PDF image is only decoded when its
// declared size is within these limits, and a FlateDecode image may never inflate
// to more bytes than its declared width × height × components.
const IMAGE_LIMITS = {
  rawPixels: 40_000_000,    // FlateDecode: decoded in full (≈120 MB for RGB)
  jpegPixels: 100_000_000,  // DCTDecode: libjpeg shrinks on load, far cheaper
  totalPixels: 600_000_000, // per document
  images: 300               // re-encoded per document; the rest stay as they are
};

async function recompressImages(pdfDoc, level) {
  const { context } = pdfDoc;
  const objects = context.enumerateIndirectObjects();
  const report = { replaced: 0, tooLarge: 0, overBudget: 0, malformed: 0 };
  let pixelsUsed = 0;
  let attempted = 0;

  // Soft masks and stencil masks are transparency data; never make them lossy.
  const maskRefs = new Set();
  for (const [, obj] of objects) {
    const dict = obj instanceof PDFRawStream ? obj.dict : null;
    if (!dict || dict.get(N("Subtype")) !== N("Image")) continue;
    for (const key of ["SMask", "Mask"]) {
      const value = dict.get(N(key));
      if (value instanceof PDFRef) maskRefs.add(value.toString());
    }
  }

  for (const [ref, obj] of objects) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (dict.get(N("Subtype")) !== N("Image")) continue;
    if (maskRefs.has(ref.toString())) continue;
    if (dict.lookup(N("ImageMask")) === PDFBool.True) continue;
    if (dict.has(N("Decode"))) continue;

    const width = dict.lookup(N("Width"))?.asNumber?.();
    const height = dict.lookup(N("Height"))?.asNumber?.();
    const comps = componentsOf(dict.get(N("ColorSpace")), context);
    const filter = single(dict.lookup(N("Filter")));
    if (!width || !height || !comps || !filter) continue;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) continue;
    const pixels = width * height;
    if (pixels < 64 * 64) continue; // tiny icons: not worth it

    const isJpeg = filter === N("DCTDecode");
    if (!isJpeg && filter !== N("FlateDecode")) continue; // JPX, CCITT, JBIG2, RunLength…
    if (pixels > (isJpeg ? IMAGE_LIMITS.jpegPixels : IMAGE_LIMITS.rawPixels)) {
      report.tooLarge += 1;
      continue;
    }
    if (attempted >= IMAGE_LIMITS.images || pixelsUsed + pixels > IMAGE_LIMITS.totalPixels) {
      report.overBudget += 1;
      continue;
    }
    attempted += 1;
    pixelsUsed += pixels;

    let pipeline;
    try {
      if (isJpeg) {
        pipeline = sharp(Buffer.from(obj.contents), { limitInputPixels: IMAGE_LIMITS.jpegPixels, sequentialRead: true });
      } else {
        if (dict.has(N("DecodeParms"))) continue; // predictors: leave as-is
        const bpc = dict.lookup(N("BitsPerComponent"))?.asNumber?.();
        if (bpc !== 8) continue;
        const expected = pixels * comps;
        let raw;
        try {
          // Never inflate past what the declared dimensions need: a stream that
          // claims 100×100 but holds 400 MB of zeros stops here at 30 KB.
          raw = zlib.inflateSync(obj.contents, { maxOutputLength: expected });
        } catch {
          report.malformed += 1;
          continue;
        }
        if (raw.length < expected) continue;
        pipeline = sharp(raw, {
          raw: { width, height, channels: comps },
          limitInputPixels: IMAGE_LIMITS.rawPixels
        });
      }

      if (Math.max(width, height) > level.maxDim) {
        pipeline = pipeline.resize({ width: level.maxDim, height: level.maxDim, fit: "inside" });
      }
      pipeline = comps === 1 ? pipeline.toColourspace("b-w") : pipeline.toColourspace("srgb");
      const { data, info } = await pipeline.jpeg({ quality: level.quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });

      // Only keep the new image if it saves at least 10%.
      if (data.length >= obj.contents.length * 0.9) continue;

      const newDict = {
        Type: "XObject",
        Subtype: "Image",
        Width: info.width,
        Height: info.height,
        ColorSpace: info.channels === 1 ? "DeviceGray" : "DeviceRGB",
        BitsPerComponent: 8,
        Filter: "DCTDecode"
      };
      const stream = context.stream(data, newDict);
      for (const key of ["SMask", "Mask", "Interpolate", "Intent", "Metadata"]) {
        const value = dict.get(N(key));
        if (value !== undefined) stream.dict.set(N(key), value);
      }
      context.assign(ref, stream);
      report.replaced += 1;
    } catch {
      // An image we cannot decode is left exactly as it was.
    }
  }
  return report;
}

async function compressWithGhostscript(inputPath, workDir, level) {
  const gs = engines.ghostscriptPath();
  if (!gs) return null;
  const outPath = tempOutputPath(workDir, ".pdf");
  try {
    await engines.run(gs, [
      "-sDEVICE=pdfwrite", "-dCompatibilityLevel=1.6", `-dPDFSETTINGS=${level.gs}`,
      "-dNOPAUSE", "-dQUIET", "-dBATCH", "-dSAFER", "-dDetectDuplicateImages=true",
      `-sOutputFile=${outPath}`, inputPath
    ], { timeoutMs: 80_000 });
    return outPath;
  } catch {
    await fs.promises.unlink(outPath).catch(() => {});
    return null;
  }
}

async function compressPdf({ inputs: [input], options, workDir }) {
  const levelName = String(options.level || "recommended").toLowerCase();
  const level = LEVELS[levelName];
  if (!level) throw badRequest("Compression level must be low, recommended or extreme.", "INVALID_LEVEL");

  const inputBytes = await fs.promises.readFile(input.path);
  const pdfDoc = await loadPdf(inputBytes); // validates encryption/corruption first
  const name = `${baseName(input.originalName, "document")}-compressed.pdf`;

  let bestPath = null;
  let bestSize = inputBytes.length;
  let engine = "none";

  const gsPath = await compressWithGhostscript(input.path, workDir, level);
  if (gsPath) {
    const size = (await fs.promises.stat(gsPath)).size;
    if (size < bestSize) {
      bestPath = gsPath;
      bestSize = size;
      engine = "ghostscript";
    } else {
      await fs.promises.unlink(gsPath).catch(() => {});
    }
  }

  let skippedNotice;
  if (!bestPath) {
    const report = await recompressImages(pdfDoc, level);
    const skipped = report.tooLarge + report.overBudget;
    if (skipped) skippedNotice = `${skipped} very large image(s) were left unchanged to keep processing within safe limits.`;
    const bytes = await pdfDoc.save({ useObjectStreams: true, updateFieldAppearances: false });
    if (bytes.length < bestSize) {
      bestPath = await writeOutput(workDir, ".pdf", bytes);
      bestSize = bytes.length;
      engine = "builtin";
    }
  }

  if (!bestPath) {
    return {
      path: await writeOutput(workDir, ".pdf", inputBytes),
      filename: name,
      contentType: "application/pdf",
      notice: ["This PDF is already well optimized, so the original file was returned unchanged.", skippedNotice].filter(Boolean).join(" "),
      stats: { inputBytes: inputBytes.length, outputBytes: inputBytes.length, engine }
    };
  }

  return {
    path: bestPath,
    filename: name,
    contentType: "application/pdf",
    notice: skippedNotice,
    stats: { inputBytes: inputBytes.length, outputBytes: bestSize, engine }
  };
}

/* ------------------------------------------------------------------- merge */

async function mergePdf({ inputs, workDir }) {
  if (inputs.length < 2) throw badRequest("Upload at least two PDF files to merge.", "NOT_ENOUGH_FILES");

  const merged = await PDFDocument.create();
  let total = 0;

  for (const [index, input] of inputs.entries()) {
    const pdf = await loadPdf(await fs.promises.readFile(input.path), {
      label: `"${input.originalName || `File ${index + 1}`}"`
    });
    total += pdf.getPageCount();
    if (total > MAX_MERGED_PAGES) {
      throw badRequest(`The merged PDF would have more than ${MAX_MERGED_PAGES} pages.`, "TOO_MANY_PAGES");
    }
    const pages = await merged.copyPages(pdf, pdf.getPageIndices());
    pages.forEach(page => merged.addPage(page));
  }

  return {
    path: await writeOutput(workDir, ".pdf", await merged.save({ useObjectStreams: true })),
    filename: "merged.pdf",
    contentType: "application/pdf",
    stats: { pages: total }
  };
}

/* ------------------------------------------------------------------- split */

async function buildPart(source, pageIndexes) {
  const out = await PDFDocument.create();
  const pages = await out.copyPages(source, pageIndexes);
  pages.forEach(page => out.addPage(page));
  return Buffer.from(await out.save({ useObjectStreams: true }));
}

function outputTooLarge() {
  return unprocessable(
    `The split files would be larger than ${Math.round(SPLIT_LIMITS.maxOutputBytes / 1024 / 1024)} MB in total. Use fewer or shorter ranges.`,
    "OUTPUT_TOO_LARGE"
  );
}

// Rejects selections whose output would be far bigger than the input before any
// page is copied: the sum of all parts' page counts, and an estimate of bytes.
function assertSplitBudget(groups, totalPages, inputBytes) {
  const outputPages = groups.reduce((sum, group) => sum + group.pages.length, 0);
  const pageLimit = Math.min(
    Math.max(totalPages * SPLIT_LIMITS.pageFactor, totalPages + SPLIT_LIMITS.extraPages),
    SPLIT_LIMITS.maxOutputPages
  );
  if (outputPages > pageLimit) {
    throw badRequest(
      `Those ranges would output ${outputPages} pages from a ${totalPages}-page PDF. Overlapping ranges may repeat pages, but the total is limited to ${pageLimit}.`,
      "TOO_MANY_OUTPUT_PAGES"
    );
  }
  if ((inputBytes / totalPages) * outputPages > SPLIT_LIMITS.maxOutputBytes) throw outputTooLarge();
  return outputPages;
}

function uniqueNames(groups, base) {
  const seen = new Map();
  return groups.map(group => {
    const stem = `${base}-pages-${group.label}`;
    const n = (seen.get(stem) || 0) + 1;
    seen.set(stem, n);
    return `${n === 1 ? stem : `${stem}-${n}`}.pdf`;
  });
}

async function splitPdf({ inputs: [input], options, workDir }) {
  const inputBytes = await fs.promises.readFile(input.path);
  const source = await loadPdf(inputBytes);
  const total = source.getPageCount();
  const mode = String(options.mode || "extract").toLowerCase();
  const base = baseName(input.originalName, "document");

  let groups;
  if (mode === "extract") {
    const pages = parsePageSelection(options.pages, total);
    return {
      path: await writeOutput(workDir, ".pdf", await buildPart(source, pages)),
      filename: `${base}-extracted.pdf`,
      contentType: "application/pdf",
      stats: { pages: pages.length }
    };
  } else if (mode === "ranges") {
    groups = parsePageGroups(options.pages, total);
  } else if (mode === "every") {
    const every = Number(options.every || 1);
    if (!Number.isInteger(every) || every < 1 || every > total) {
      throw badRequest(`"Every N pages" must be a whole number between 1 and ${total}.`, "INVALID_SPLIT");
    }
    groups = [];
    for (let start = 0; start < total; start += every) {
      const pages = [];
      for (let i = start; i < Math.min(start + every, total); i += 1) pages.push(i);
      groups.push({ label: pages.length === 1 ? `${start + 1}` : `${start + 1}-${start + pages.length}`, pages });
    }
  } else {
    throw badRequest("Split mode must be extract, ranges or every.", "INVALID_SPLIT");
  }

  if (groups.length > MAX_SPLIT_OUTPUTS) {
    throw badRequest(`That would create ${groups.length} files. The limit is ${MAX_SPLIT_OUTPUTS}.`, "TOO_MANY_OUTPUTS");
  }
  const outputPages = assertSplitBudget(groups, total, inputBytes.length);

  if (groups.length === 1) {
    return {
      path: await writeOutput(workDir, ".pdf", await buildPart(source, groups[0].pages)),
      filename: `${base}-pages-${groups[0].label}.pdf`,
      contentType: "application/pdf",
      stats: { files: 1, pages: outputPages }
    };
  }

  // Each part goes to disk as soon as it is built, so memory holds one part at a
  // time; the running total stops the job as soon as the byte budget is spent.
  const names = uniqueNames(groups, base);
  const entries = [];
  let written = 0;
  for (const [index, group] of groups.entries()) {
    const bytes = await buildPart(source, group.pages);
    written += bytes.length;
    if (written > SPLIT_LIMITS.maxOutputBytes) throw outputTooLarge();
    entries.push({ name: names[index], path: await writeOutput(workDir, ".pdf", bytes) });
  }

  const zipPath = path.join(workDir, `split-${Date.now()}.zip`);
  try {
    await writeZipFromFiles(zipPath, entries, { maxBytes: SPLIT_LIMITS.maxOutputBytes });
  } catch (err) {
    if (err.code === "ZIP_TOO_LARGE") throw outputTooLarge();
    throw err;
  } finally {
    await Promise.all(entries.map(entry => fs.promises.unlink(entry.path).catch(() => {})));
  }
  return {
    path: zipPath,
    filename: `${base}-split.zip`,
    contentType: "application/zip",
    stats: { files: entries.length, pages: outputPages }
  };
}

/* ------------------------------------------------------------- PDF → Word */

let pdfjsPromise;
function loadPdfjs() {
  pdfjsPromise ||= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

const PDFJS_ROOT = path.dirname(require.resolve("pdfjs-dist/package.json"));
// pdf.js wants forward-slash "factory URLs" ending in "/" (also on Windows).
const factoryUrl = dir => path.join(PDFJS_ROOT, dir).split(path.sep).join("/") + "/";
const STANDARD_FONTS = factoryUrl("standard_fonts");
const CMAPS = factoryUrl("cmaps");
const WASM = factoryUrl("wasm");

// XML 1.0 forbids most control characters; leaving them in produces a corrupt DOCX.
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const cleanText = text => String(text).replace(INVALID_XML, "");

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function extractPages(data) {
  // pdf.js inflates page content, fonts and cmaps itself; measure them first.
  await assertPdfStreamsBounded(Buffer.from(data.buffer, data.byteOffset, data.byteLength));

  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    // Text extraction never needs pixels: 0 makes pdf.js skip decoding every image
    // (an 8000×8000 JPEG on three pages previously cost ~360 MB).
    maxImageSize: 0,
    isImageDecoderSupported: false,
    isOffscreenCanvasSupported: false,
    disableFontFace: true,
    fontExtraProperties: true, // exposes real font names (…-Bold, …-Italic)
    useSystemFonts: false,
    standardFontDataUrl: STANDARD_FONTS,
    cMapUrl: CMAPS,
    cMapPacked: true,
    wasmUrl: WASM,
    verbosity: 0
  });

  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    if (err?.name === "PasswordException") {
      throw badRequest("This PDF is password-protected. Remove the password and try again.", "PDF_ENCRYPTED");
    }
    throw unprocessable("The PDF could not be read. It may be damaged or not a real PDF.", "INVALID_PDF");
  }

  const pages = [];
  try {
    if (doc.numPages > MAX_PDF_PAGES) {
      throw badRequest(`This PDF has ${doc.numPages} pages. The limit is ${MAX_PDF_PAGES}.`, "TOO_MANY_PAGES");
    }
    for (let number = 1; number <= doc.numPages; number += 1) {
      const page = await doc.getPage(number);
      const viewport = page.getViewport({ scale: 1 });
      await page.getOperatorList(); // loads fonts so their real names (…-Bold) are known
      const content = await page.getTextContent();

      const fontInfo = name => {
        try {
          const font = page.commonObjs.get(name);
          const fontName = String(font?.name || "");
          return { bold: Boolean(font?.bold) || /bold|black|heavy|semibold|demi/i.test(fontName), italic: Boolean(font?.italic) || /italic|oblique/i.test(fontName) };
        } catch {
          return { bold: false, italic: false };
        }
      };

      const items = content.items
        .filter(item => typeof item.str === "string")
        .map(item => ({
          text: item.str,
          x: item.transform[4],
          y: item.transform[5],
          size: Math.abs(item.transform[3]) || Math.abs(item.transform[0]) || item.height || 10,
          width: item.width,
          eol: item.hasEOL,
          ...fontInfo(item.fontName)
        }));

      pages.push({ width: viewport.width, height: viewport.height, items });
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return pages;
}

// Groups positioned text items into lines, then lines into paragraphs.
function buildParagraphs(items) {
  const lines = [];
  for (const item of items) {
    if (!item.text && !item.eol) continue;
    const last = lines[lines.length - 1];
    const sameLine = last && Math.abs(last.y - item.y) <= Math.max(2, item.size * 0.35);
    if (!sameLine) {
      lines.push({ y: item.y, size: item.size, runs: [], right: -Infinity });
    }
    const line = lines[lines.length - 1];
    if (item.text) {
      const gap = item.x - line.right;
      const prev = line.runs[line.runs.length - 1];
      if (prev && gap > item.size * 0.25 && !/\s$/.test(prev.text) && !/^\s/.test(item.text)) {
        prev.text += " ";
      }
      if (prev && prev.bold === item.bold && prev.italic === item.italic) prev.text += item.text;
      else line.runs.push({ text: item.text, bold: item.bold, italic: item.italic });
      line.right = Math.max(line.right, item.x + (item.width || 0));
      line.size = Math.max(line.size, item.size);
    }
  }

  const nonEmpty = lines.filter(line => line.runs.some(run => run.text.trim()));
  const paragraphs = [];
  for (const line of nonEmpty) {
    const prev = paragraphs[paragraphs.length - 1];
    const gap = prev ? prev.lastY - line.y : Infinity;
    const continues = prev && gap > 0 && gap <= line.size * 1.75 && Math.abs(prev.size - line.size) < 1.5;
    if (continues) {
      const last = prev.runs[prev.runs.length - 1];
      if (/-$/.test(last.text) && !/\s-$/.test(last.text)) last.text = last.text.slice(0, -1);
      else last.text = last.text.replace(/\s*$/, " ");
      prev.runs.push(...line.runs);
      prev.lastY = line.y;
    } else {
      paragraphs.push({ runs: line.runs.map(run => ({ ...run })), size: line.size, lastY: line.y });
    }
  }
  return paragraphs;
}

async function pdfToWord({ inputs: [input], workDir }) {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = require("docx");
  const data = new Uint8Array(await fs.promises.readFile(input.path));
  const pages = await extractPages(data);

  const allItems = pages.flatMap(page => page.items).filter(item => item.text.trim());
  if (!allItems.length) {
    throw unprocessable(
      "This PDF has no selectable text (it is probably a scan or images). Text recognition (OCR) is not supported yet.",
      "NO_TEXT_LAYER"
    );
  }

  const bodySize = median(allItems.flatMap(item => Array(Math.min(item.text.length, 50)).fill(item.size)));
  const children = [];

  pages.forEach((page, pageIndex) => {
    const paragraphs = buildParagraphs(page.items);
    paragraphs.forEach((paragraph, index) => {
      const ratio = paragraph.size / (bodySize || 11);
      const heading = ratio >= 1.45 ? HeadingLevel.HEADING_1 : ratio >= 1.2 ? HeadingLevel.HEADING_2 : undefined;
      const halfPoints = Math.round(Math.min(Math.max(paragraph.size, 6), 72) * 2);
      children.push(new Paragraph({
        heading,
        pageBreakBefore: pageIndex > 0 && index === 0,
        spacing: { after: 120 },
        children: paragraph.runs
          .map(run => ({ ...run, text: cleanText(run.text) }))
          .filter(run => run.text)
          .map(run => new TextRun({ text: run.text, bold: run.bold, italics: run.italic, size: halfPoints }))
      }));
    });
    if (!paragraphs.length && pageIndex > 0) children.push(new Paragraph({ pageBreakBefore: true, children: [] }));
  });

  const first = pages[0];
  const doc = new Document({
    creator: "QuickConvert",
    sections: [{
      properties: {
        page: {
          size: { width: Math.round(first.width * 20), height: Math.round(first.height * 20) },
          margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 }
        }
      },
      children
    }]
  });

  return {
    path: await writeOutput(workDir, ".docx", await Packer.toBuffer(doc)),
    filename: `${baseName(input.originalName, "document")}.docx`,
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    stats: { pages: pages.length }
  };
}

module.exports = {
  SPLIT_LIMITS,
  IMAGE_LIMITS,
  compressPdf,
  mergePdf,
  splitPdf,
  pdfToWord,
  recompressImages
};
