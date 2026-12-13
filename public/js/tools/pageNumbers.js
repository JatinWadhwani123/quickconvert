// Add Page Numbers (Phase 4 Stage 4.4c): numbers PDF pages in the browser with a
// self-hosted pdf-lib (/vendor/pdf-lib/pdf-lib.min.js). The PDF is never uploaded.
// pdf-lib is loaded on demand by /js/core/pdfLibLoader.js (Stage 5.5).
// Numbers are real text in Helvetica (a PDF standard font: no font file is downloaded),
// black, with no background. Only a new content stream is appended to each numbered page:
// its /Rotate, size, boxes and original content stay as they were. A number is placed
// on the visible page (crop box, rotation applied) and drawn upright as the reader sees it.
(() => {
  const FORMATS = {
    number: (n) => `${n}`,
    page: (n) => `Page ${n}`,
    of: (n, m) => `${n} of ${m}`,
    pageOf: (n, m) => `Page ${n} of ${m}`
  };
  const SIZES = { small: 9, medium: 11, large: 14 }; // points on an A4 page; scaled by page size
  const POSITIONS = ["bottom-center", "bottom-right", "bottom-left", "top-center", "top-right", "top-left"];
  const A4_SHORT = 595;

  // "1, 3-5" → [[1, 1], [3, 5]] (form only; the page count is checked by pagesIn).
  function parseRanges(text) {
    const value = String(text || "").trim();
    if (!value) throw new Error("Enter the pages to number, for example 1, 3-5.");
    return value.split(",").map(raw => {
      const token = raw.trim();
      const match = /^(\d{1,6})(?:\s*-\s*(\d{1,6}))?$/.exec(token);
      if (!match) throw new Error(`"${token || ","}" is not a page or a range. Use page numbers and ranges, for example 1, 3-5.`);
      const from = Number(match[1]);
      const to = match[2] === undefined ? from : Number(match[2]);
      if (from > to) throw new Error(`"${token}" goes backwards. Write it as ${to}-${from}.`);
      return [from, to];
    });
  }
  function pagesIn(ranges, count) {
    const pages = new Set();
    for (const [from, to] of ranges) {
      for (const n of [from, to]) {
        if (n < 1 || n > count) throw new Error(`Page ${n} does not exist. This PDF has ${count} ${count === 1 ? "page" : "pages"}.`);
      }
      for (let n = from; n <= to; n += 1) pages.add(n);
    }
    return [...pages].sort((a, b) => a - b);
  }

  // Which pages get a number, and the text of each. N starts at `start` on the first
  // numbered page; M is the last number printed. Unnumbered pages do not count.
  function plan(count, { ranges = null, skipFirst = false, start = 1, format = "pageOf" }) {
    let pages = ranges ? pagesIn(ranges, count) : Array.from({ length: count }, (_, i) => i + 1);
    if (skipFirst) pages = pages.filter(n => n !== 1);
    if (!pages.length) throw new Error("No pages are left to number. Choose more pages, or set \"First page\" to \"Number it\".");
    const last = start + pages.length - 1;
    return pages.map((page, i) => ({ page, text: FORMATS[format](start + i, last) }));
  }

  // Visible-page coordinates (u to the right, v up, from the visible bottom-left corner)
  // → page coordinates, for a page shown rotated clockwise by `rotation`.
  function toPage(u, v, box, rotation) {
    const { x, y, width: w, height: h } = box;
    switch (rotation) {
      case 90: return [x + w - v, y + u];
      case 180: return [x + w - u, y + h - v];
      case 270: return [x + v, y + h - u];
      default: return [x + u, y + v];
    }
  }

  // Draws the numbers on `doc` (a pdf-lib PDFDocument). `lib` is pdf-lib.
  async function addNumbers(lib, doc, options) {
    const { StandardFonts, rgb, degrees } = lib;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages();
    const items = plan(pages.length, options);
    const position = POSITIONS.includes(options.position) ? options.position : "bottom-center";
    const [vertical, horizontal] = position.split("-");
    for (const { page: n, text } of items) {
      const page = pages[n - 1];
      const box = page.getCropBox();
      const rotation = ((page.getRotation().angle % 360) + 360) % 360;
      const turned = rotation === 90 || rotation === 270;
      const W = turned ? box.height : box.width;   // visible width
      const H = turned ? box.width : box.height;   // visible height
      const scale = Math.min(W, H) / A4_SHORT;
      const size = Math.min(48, Math.max(6, (SIZES[options.size] || SIZES.medium) * scale));
      const margin = Math.max(8, 28 * scale);
      const width = font.widthOfTextAtSize(text, size);
      const capHeight = font.heightAtSize(size, { descender: false });
      const u = horizontal === "left" ? margin : horizontal === "right" ? W - margin - width : (W - width) / 2;
      const v = vertical === "top" ? H - margin - capHeight : margin;
      const [px, py] = toPage(u, v, box, rotation);
      page.drawText(text, { x: px, y: py, size, font, color: rgb(0, 0, 0), rotate: degrees(rotation) });
    }
    return items;
  }

  const api = { FORMATS, SIZES, POSITIONS, parseRanges, pagesIn, plan, toPage, addNumbers };
  if (typeof module !== "undefined" && module.exports) module.exports = api; // for the tests
  if (typeof document === "undefined") return;

  /* --------------------------------------------------------------- page UI */
  const form = document.getElementById("convertForm");
  if (!form || !window.QCTools || !window.QCPdfLib) return;
  let PDFDocument; // set from pdf-lib once it is loaded
  async function pdfLib() { ({ PDFDocument } = await QCPdfLib.ready(form, QCTools.show)); }
  const MAX_PAGES = 300;
  const $ = id => document.getElementById(id);
  const pagesMode = $("numberPages");
  const rangeField = document.querySelector("[data-number-range]");
  const preview = $("numberPreview");

  let selected = null;
  let pageCount = 0;
  let loadError = null;
  let loading = 0;
  let busy = false;

  async function load(file) {
    // The ignoreEncryption option is never set, so an encrypted PDF is refused, never rewritten.
    try {
      return await PDFDocument.load(new Uint8Array(await file.arrayBuffer()), { updateMetadata: false });
    } catch (err) {
      const error = new Error(/encrypt/i.test(err?.message || "")
        ? "This PDF is encrypted or password-protected. Remove the protection and try again."
        : "This file is not a valid PDF or is damaged.");
      error.final = true;
      throw error;
    }
  }

  // The settings as plan() takes them. Throws an Error with a message for the user.
  function settings(count) {
    const start = $("startNumber").value.trim();
    if (!/^\d{1,5}$/.test(start) || Number(start) < 1) throw new Error("Enter a start number from 1 to 99999.");
    const ranged = pagesMode.value === "range";
    const ranges = ranged ? parseRanges($("pageRange").value) : null;
    const options = { ranges, skipFirst: $("skipFirst").value === "skip", start: Number(start), format: $("numberFormat").value, position: $("position").value, size: $("numberSize").value };
    return count ? { options, items: plan(count, options) } : { options, items: null };
  }

  function updatePreview() {
    if (rangeField) rangeField.hidden = pagesMode.value !== "range";
    try {
      if (pageCount) {
        const { items } = settings(pageCount);
        const pages = items.length === 1 ? "1 page gets a number" : `${items.length} pages get a number`;
        preview.textContent = `Preview: “${items[0].text}” on page ${items[0].page}; ${pages}, ending with “${items[items.length - 1].text}”.`;
      } else {
        const example = plan(12, { ...settings(0).options, ranges: null });
        preview.textContent = `Preview: “${example[Math.min(2, example.length - 1)].text}” (example for a 12-page PDF).`;
      }
      preview.dataset.kind = "info";
    } catch (err) {
      preview.textContent = err.message;
      preview.dataset.kind = "error";
    }
  }
  form.addEventListener("input", updatePreview);
  form.addEventListener("change", updatePreview);

  async function read(file) {
    const token = ++loading;
    pageCount = 0;
    loadError = null;
    updatePreview();
    try {
      await pdfLib();
      if (token !== loading) return;
      QCTools.show(form, "Reading the PDF…");
      const doc = await load(file);
      const count = doc.getPageCount();
      if (count > MAX_PAGES) {
        const error = new Error(`This PDF has ${count} pages. Number up to ${MAX_PAGES} pages at a time (use Split PDF first).`);
        error.final = true;
        throw error;
      }
      if (token !== loading) return;
      pageCount = count;
      updatePreview();
      QCTools.show(form, count === 1 ? "1 page found." : `${count} pages found.`);
    } catch (err) {
      if (token !== loading) return;
      if (err.pdfLib) return QCTools.show(form, err.message, "error"); // not the file's fault: tried again on submit
      loadError = err.message;
      updatePreview();
      QCTools.show(form, err.message, "error");
    }
  }

  const input = QCTools.dropzone(form, {
    kind: "pdf",
    multiple: false,
    onFiles: files => { selected = files[0] || null; showSelection(); if (selected) read(selected); }
  });
  QCPdfLib.warm(form);
  const outcome = QCTools.resultUI(form, { onStartOver: () => clear() });
  function clear() {
    selected = null;
    loading += 1;
    pageCount = 0;
    loadError = null;
    input.value = "";
    showSelection();
    updatePreview();
  }
  function showSelection() {
    QCTools.describe(form, selected ? [selected] : [], () => { clear(); QCTools.show(form, ""); input.focus(); });
  }
  updatePreview();

  const stemOf = name => String(name || "document").replace(/\.pdf$/i, "") || "document";

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    outcome.clear();
    QCTools.clearFailure(form);
    if (!selected) return QCTools.show(form, "Choose a PDF first.", "error");
    if (loadError) return QCTools.show(form, loadError, "error");
    if (!pageCount && !QCPdfLib.isReady()) return read(selected); // pdf-lib failed to load: try again
    if (!pageCount) return QCTools.show(form, "The PDF is still being read. Try again in a moment.", "error");
    let chosen;
    try { chosen = settings(pageCount); } catch (err) { return QCTools.show(form, err.message, "error"); }

    busy = true;
    const button = form.querySelector("button[type=submit]");
    if (button) button.disabled = true;
    const progress = QCTools.progressUI(form);
    progress.start("Adding page numbers…");
    QCTools.fileState(form, "processing");
    QCTools.show(form, "Adding page numbers…");
    try {
      const doc = await load(selected);
      if (doc.getPageCount() !== pageCount) throw new Error("The file changed after it was chosen. Choose it again.");
      const items = await addNumbers(await QCPdfLib.load(), doc, chosen.options);
      progress.upload(0.8, "Saving the PDF…");
      QCTools.show(form, "Saving the PDF…");
      const bytes = await doc.save({ updateFieldAppearances: false });
      const result = { blob: new Blob([bytes], { type: "application/pdf" }), filename: `${stemOf(selected.name)}-numbered.pdf` };
      progress.done();
      QCTools.fileState(form, "done");
      QCTools.show(form, QCTools.successText(result), "success");
      outcome.show(result, {
        facts: [`${items.length} of ${pageCount} ${pageCount === 1 ? "page" : "pages"} numbered, “${items[0].text}” to “${items[items.length - 1].text}” — in your browser; nothing was uploaded`]
      });
    } catch (err) {
      progress.done();
      QCTools.fileState(form, "ready");
      QCTools.failure(form, { message: err?.message || "Adding page numbers failed." }, { retry: !err?.final });
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
})();
