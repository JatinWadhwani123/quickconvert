// Add Watermark (Phase 4 Stage 4.4d): a text watermark on PDF pages, in the browser, with a
// self-hosted pdf-lib (/vendor/pdf-lib/pdf-lib.min.js). The PDF is never uploaded.
// pdf-lib is loaded on demand by /js/core/pdfLibLoader.js (Stage 5.5).
// The text is real text in Helvetica (a PDF standard font: no font file is downloaded), so only
// characters Helvetica can encode are accepted; anything else is refused before processing.
// It is appended to each chosen page's content (not an annotation): /Rotate, size, boxes and the
// original content stay as they were. Placement is on the visible page (crop box, rotation
// applied); the angle is the angle the reader sees, and the text always fits inside the page.
// A visible watermark is a label, not a security feature: PDF editors can remove or cover it.
(() => {
  const MAX_CHARS = 60;
  const OPACITY = { "10": 0.1, "20": 0.2, "30": 0.3, "50": 0.5 };
  const SIZES = { small: 36, medium: 60, large: 90 }; // points on an A4 page; scaled by page size, then capped to fit
  const ANGLES = { diagonal: 45, horizontal: 0, "diagonal-down": -45 };
  const POSITIONS = ["center", "top", "bottom"];
  const COLORS = { gray: [0.45, 0.45, 0.45], red: [0.78, 0.12, 0.12], blue: [0.1, 0.27, 0.68] };
  const A4_SHORT = 595;
  const NAMED = { "\n": "line break", "\r": "line break", "\t": "tab" };

  // Same page-range rules as Add Page Numbers and Rotate PDF.
  function parseRanges(text) {
    const value = String(text || "").trim();
    if (!value) throw new Error("Enter the pages to watermark, for example 1, 3-5.");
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

  // How a refused character is shown: itself if visible, else a name.
  function shown(ch) {
    if (NAMED[ch]) return NAMED[ch];
    if (/[\p{C}\p{Z}]/u.test(ch) && ch !== " ") return `invisible character U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
    return ch;
  }
  // The watermark text, checked. canEncode(ch) says whether Helvetica can draw ch.
  function checkText(raw, canEncode) {
    const text = String(raw ?? "").trim();
    if (!text) throw new Error("Enter the watermark text.");
    const bad = [];
    for (const ch of text) {
      const control = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(ch);
      if (control || !canEncode(ch)) {
        const label = shown(ch);
        if (!bad.includes(label)) bad.push(label);
      }
    }
    if (bad.length) throw new Error(`These characters can't be used: ${bad.join(", ")}. Use Latin letters, digits and common punctuation.`);
    const length = [...text].length;
    if (length > MAX_CHARS) throw new Error(`The text is ${length} characters long. Use at most ${MAX_CHARS}.`);
    return text;
  }

  // Visible-page coordinates (u to the right, v up, from the visible bottom-left corner)
  // → page coordinates, for a page shown rotated clockwise by `rotation`.
  // A copy of the same function in pageNumbers.js (a test compares their output).
  function toPage(u, v, box, rotation) {
    const { x, y, width: w, height: h } = box;
    switch (rotation) {
      case 90: return [x + w - v, y + u];
      case 180: return [x + w - u, y + h - v];
      case 270: return [x + v, y + h - u];
      default: return [x + u, y + v];
    }
  }

  // Where and how big the text goes on one page. W, H: the visible size.
  function layout(font, text, W, H, { size = "medium", angle = "diagonal", position = "center" }) {
    const scale = Math.min(W, H) / A4_SHORT;
    const margin = Math.max(8, 28 * scale);
    const theta = (ANGLES[angle] ?? 45) * Math.PI / 180;
    const cos = Math.abs(Math.cos(theta));
    const sin = Math.abs(Math.sin(theta));
    // Width and cap height are proportional to the font size: measure at 1 pt.
    const w1 = font.widthOfTextAtSize(text, 1);
    const h1 = font.heightAtSize(1, { descender: false });
    const halfX1 = (w1 * cos + h1 * sin) / 2; // half the rotated box, per point of font size
    const halfY1 = (w1 * sin + h1 * cos) / 2;
    const wanted = (SIZES[size] || SIZES.medium) * scale;
    const fontSize = Math.min(wanted, (W / 2 - margin) / halfX1, (H / 2 - margin) / halfY1);
    const halfY = halfY1 * fontSize;
    const cx = W / 2;
    const cy = position === "top" ? H - margin - halfY : position === "bottom" ? margin + halfY : H / 2;
    // drawText starts at the baseline's left end: step back from the centre along the text.
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const dx = (w1 * fontSize) / 2;
    const dy = (h1 * fontSize) / 2;
    return { fontSize, u: cx - (dx * c - dy * s), v: cy - (dx * s + dy * c), angle: theta * 180 / Math.PI, margin };
  }

  function plan(count, ranges) {
    const pages = ranges ? pagesIn(ranges, count) : Array.from({ length: count }, (_, i) => i + 1);
    if (!pages.length) throw new Error("No pages are chosen.");
    return pages;
  }

  // Draws the watermark on `doc` (a pdf-lib PDFDocument). `lib` is pdf-lib. Returns the pages.
  async function addWatermark(lib, doc, options) {
    const { StandardFonts, rgb, degrees } = lib;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const text = checkText(options.text, ch => { try { font.encodeText(ch); return true; } catch { return false; } });
    const pages = doc.getPages();
    const chosen = plan(pages.length, options.ranges || null);
    const color = rgb(...(COLORS[options.color] || COLORS.gray));
    const opacity = OPACITY[String(options.opacity)] ?? 0.3;
    for (const n of chosen) {
      const page = pages[n - 1];
      const box = page.getCropBox();
      const rotation = ((page.getRotation().angle % 360) + 360) % 360;
      const turned = rotation === 90 || rotation === 270;
      const W = turned ? box.height : box.width;
      const H = turned ? box.width : box.height;
      const at = layout(font, text, W, H, options);
      const [x, y] = toPage(at.u, at.v, box, rotation);
      page.drawText(text, { x, y, size: at.fontSize, font, color, opacity, rotate: degrees(rotation + at.angle) });
    }
    return chosen;
  }

  const api = { MAX_CHARS, OPACITY, SIZES, ANGLES, POSITIONS, COLORS, parseRanges, pagesIn, checkText, toPage, layout, plan, addWatermark };
  if (typeof module !== "undefined" && module.exports) module.exports = api; // for the tests
  if (typeof document === "undefined") return;

  /* --------------------------------------------------------------- page UI */
  const form = document.getElementById("convertForm");
  if (!form || !window.QCTools || !window.QCPdfLib) return;
  let PDFDocument, StandardFonts; // set from pdf-lib once it is loaded
  const MAX_PAGES = 300;
  const $ = id => document.getElementById(id);
  const pagesMode = $("watermarkPages");
  const rangeField = document.querySelector("[data-watermark-range]");
  const preview = $("watermarkPreview");
  const ANGLE_WORDS = { diagonal: "diagonal", horizontal: "horizontal", "diagonal-down": "diagonal, falling" };

  let canEncode = null; // set once Helvetica is ready (a throwaway document; nothing is drawn)
  let selected = null;
  let pageCount = 0;
  let loadError = null;
  let loading = 0;
  let busy = false;

  // pdf-lib, then Helvetica's character check. Before that, the preview accepts printable
  // ASCII (all of it is in Helvetica) and says "Getting ready…" for anything else.
  let fontReady = null;
  function prepare(lib) {
    ({ PDFDocument, StandardFonts } = lib);
    fontReady ??= PDFDocument.create().then(d => d.embedFont(StandardFonts.Helvetica)).then(font => {
      canEncode = ch => { try { font.encodeText(ch); return true; } catch { return false; } };
      updatePreview();
    });
    return fontReady;
  }
  async function pdfLib() { await prepare(await QCPdfLib.ready(form, QCTools.show)); }
  // Quietly (no "Preparing…"): typing in the text field, or text the preview can't check yet.
  const warmFont = () => { QCPdfLib.load().then(prepare).catch(() => {}); };
  $("watermarkText")?.addEventListener("focus", warmFont, { once: true });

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

  // The settings as addWatermark() takes them. Throws an Error with a message for the user.
  function settings(count) {
    if (!canEncode && /[^ -~]/.test($("watermarkText").value.trim())) { warmFont(); throw new Error("Getting ready…"); }
    const text = checkText($("watermarkText").value, canEncode || (ch => ch >= " " && ch <= "~"));
    const ranges = pagesMode.value === "range" ? parseRanges($("pageRange").value) : null;
    const options = { text, ranges, opacity: $("opacity").value, size: $("watermarkSize").value, angle: $("angle").value, position: $("position").value, color: $("color").value };
    return { options, pages: count ? plan(count, ranges) : null };
  }

  function updatePreview() {
    if (rangeField) rangeField.hidden = pagesMode.value !== "range";
    try {
      const { options, pages } = settings(pageCount);
      const where = pageCount
        ? (pages.length === pageCount ? `on all ${pageCount} ${pageCount === 1 ? "page" : "pages"}` : `on ${pages.length} of ${pageCount} pages`)
        : (options.ranges ? "on the pages you choose" : "on every page");
      preview.textContent = `Preview: “${options.text}”, ${options.opacity}% opacity, ${ANGLE_WORDS[options.angle] || "diagonal"}, ${options.color}, ${where}.`;
      preview.dataset.kind = "info";
    } catch (err) {
      preview.textContent = err.message;
      preview.dataset.kind = err.message === "Getting ready…" ? "info" : "error";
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
        const error = new Error(`This PDF has ${count} pages. Watermark up to ${MAX_PAGES} pages at a time (use Split PDF first).`);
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
    progress.start("Adding the watermark…");
    QCTools.fileState(form, "processing");
    QCTools.show(form, "Adding the watermark…");
    try {
      const doc = await load(selected);
      if (doc.getPageCount() !== pageCount) throw new Error("The file changed after it was chosen. Choose it again.");
      const pages = await addWatermark(await QCPdfLib.load(), doc, chosen.options);
      progress.upload(0.8, "Saving the PDF…");
      QCTools.show(form, "Saving the PDF…");
      const bytes = await doc.save({ updateFieldAppearances: false });
      const result = { blob: new Blob([bytes], { type: "application/pdf" }), filename: `${stemOf(selected.name)}-watermarked.pdf` };
      progress.done();
      QCTools.fileState(form, "done");
      QCTools.show(form, QCTools.successText(result), "success");
      outcome.show(result, {
        facts: [`“${chosen.options.text}” added to ${pages.length} of ${pageCount} ${pageCount === 1 ? "page" : "pages"} — in your browser; nothing was uploaded`]
      });
    } catch (err) {
      progress.done();
      QCTools.fileState(form, "ready");
      QCTools.failure(form, { message: err?.message || "Adding the watermark failed." }, { retry: !err?.final });
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
})();
