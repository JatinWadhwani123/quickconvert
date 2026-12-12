// Memory test cases. Each runs in its own child process (see isolate.js).
// expect: "ok" = must succeed; "reject" = must fail with a clean 4xx;
// "safe" = either outcome is fine as long as memory stays bounded.
const f = require("./fixtures");

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const CASES = {
  /* R-01 Compress PDF */
  "compress:lying-image-bomb": { issue: "R-01", tool: "compressPdf", build: () => f.pdfLyingImageBomb(400), name: "bomb.pdf", mime: PDF, options: { level: "recommended" }, expect: "safe" },
  "compress:huge-dimension-image": { issue: "R-01", tool: "compressPdf", build: () => f.pdfHugeDimensionImage(20000), name: "huge.pdf", mime: PDF, options: { level: "recommended" }, expect: "safe" },
  "compress:many-images": { issue: "R-01", tool: "compressPdf", build: () => f.pdfManyImages(60, 3000), name: "many.pdf", mime: PDF, options: { level: "recommended" }, expect: "ok" },
  "compress:object-stream-bomb": { issue: "R-01", tool: "compressPdf", build: () => f.pdfObjectStreamBomb(400), name: "objstm.pdf", mime: PDF, options: { level: "recommended" }, expect: "reject" },
  "compress:scanned-pages (benign)": { issue: "R-01", tool: "compressPdf", build: () => f.pdfScannedPages(), name: "scan.pdf", mime: PDF, options: { level: "recommended" }, expect: "ok" },

  /* R-02 Split PDF */
  "split:ranges-amplification": { issue: "R-02", tool: "splitPdf", build: () => f.pdfThreePhotos(), name: "photos.pdf", mime: PDF, options: { mode: "ranges", pages: Array(125).fill("1-3").join(",") }, expect: "reject" },
  "split:shared-image-output-bomb": { issue: "R-02", tool: "splitPdf", build: () => f.pdfSharedLargeImage(70, 1200), name: "shared.pdf", mime: PDF, options: { mode: "every", every: "1" }, expect: "reject" },
  "split:object-stream-bomb": { issue: "R-02", tool: "splitPdf", build: () => f.pdfObjectStreamBomb(400), name: "objstm.pdf", mime: PDF, options: { mode: "every", every: "1" }, expect: "reject" },
  "split:every-page (benign)": { issue: "R-02", tool: "splitPdf", build: () => f.pdfThreePhotos(), name: "photos.pdf", mime: PDF, options: { mode: "every", every: "1" }, expect: "ok" },
  "split:overlapping-ranges (benign)": { issue: "R-02", tool: "splitPdf", build: () => f.pdfThreePhotos(), name: "photos.pdf", mime: PDF, options: { mode: "ranges", pages: "1-2,2-3,1-3" }, expect: "ok" },

  /* R-03 Word → PDF */
  "word:png-10000px": { issue: "R-03", tool: "wordToPdf", build: () => f.docxPngBomb(10000), name: "png-bomb.docx", mime: DOCX, expect: "ok" },
  "word:jpeg-12000px": { issue: "R-03", tool: "wordToPdf", build: () => f.docxJpegBomb(12000), name: "jpeg-bomb.docx", mime: DOCX, expect: "ok" },
  "word:repeated-image-x80": { issue: "R-03", tool: "wordToPdf", build: () => f.docxRepeatedImage(80, 3000), name: "repeat.docx", mime: DOCX, expect: "safe" },
  "word:document-xml-zip-bomb": { issue: "R-03", tool: "wordToPdf", build: () => f.docxXmlBomb(600), name: "xml-bomb.docx", mime: DOCX, expect: "reject" },
  "word:normal (benign)": { issue: "R-03", tool: "wordToPdf", build: () => f.docxNormal(), name: "report.docx", mime: DOCX, expect: "ok" },

  /* R-05 PDF → Word */
  "pdf2word:shared-8000px-jpeg": { issue: "R-05", tool: "pdfToWord", build: () => f.pdfSharedHugeJpeg(8000), name: "photo-pages.pdf", mime: PDF, expect: "ok" },
  "pdf2word:content-stream-bomb": { issue: "R-05", tool: "pdfToWord", build: () => f.pdfContentStreamBomb(400), name: "content-bomb.pdf", mime: PDF, expect: "reject" },
  "pdf2word:object-stream-bomb": { issue: "R-05", tool: "pdfToWord", build: () => f.pdfObjectStreamBomb(400), name: "objstm.pdf", mime: PDF, expect: "reject" },
  "pdf2word:text (benign)": { issue: "R-05", tool: "pdfToWord", build: () => f.textPdf(20), name: "text.pdf", mime: PDF, expect: "ok" }
};

// A small valid input per tool, run first so module loading is not counted as "peak".
const WARMUP = {
  compressPdf: { build: () => f.textPdf(1), name: "w.pdf", mime: PDF, options: { level: "recommended" } },
  splitPdf: { build: () => f.textPdf(2), name: "w.pdf", mime: PDF, options: { mode: "every", every: "1" } },
  pdfToWord: { build: () => f.textPdf(1), name: "w.pdf", mime: PDF },
  wordToPdf: { build: () => f.docxNormal(), name: "w.docx", mime: DOCX }
};

module.exports = { CASES, WARMUP };
