// Rotate PDF (Phase 4 Stage 4.4a): rotates all pages or chosen pages in the browser with
// a self-hosted pdf-lib (/vendor/pdf-lib/pdf-lib.min.js). The PDF is never uploaded.
// pdf-lib is loaded on demand by /js/core/pdfLibLoader.js (Stage 5.5).
// Rotation is added to each page's current rotation, including one inherited from the
// page tree, and the result is always 0, 90, 180 or 270 degrees.
(() => {
  const form = document.getElementById("convertForm");
  if (!form || !window.QCTools || !window.QCPdfLib) return;
  let PDFDocument, degrees; // set from pdf-lib once it is loaded

  // The same memory-safety approach as PDF to JPG/PNG: a page cap, no byte limit of its own.
  const MAX_PAGES = 300;
  const ANGLES = { 90: "90° clockwise", 180: "180°", 270: "90° counter-clockwise" };

  const pagesMode = document.getElementById("rotatePages");
  const rangeField = document.querySelector("[data-rotate-range]");
  const rangeInput = document.getElementById("pageRange");
  function syncRange() {
    const ranged = pagesMode?.value === "range";
    if (rangeField) rangeField.hidden = !ranged;
  }
  pagesMode?.addEventListener("change", syncRange);
  syncRange();

  let selected = null;
  let busy = false;

  const input = QCTools.dropzone(form, {
    kind: "pdf",
    multiple: false,
    onFiles: files => { selected = files[0] || null; showSelection(); if (selected) QCPdfLib.load().catch(() => {}); }
  });
  QCPdfLib.warm(form);
  const outcome = QCTools.resultUI(form, {
    onStartOver: () => { selected = null; showSelection(); }
  });
  function showSelection() {
    QCTools.describe(form, selected ? [selected] : [], () => {
      selected = null;
      input.value = "";
      showSelection();
    });
  }

  // "1, 3-5" → [[1, 1], [3, 5]]. Checks the form only; throws an Error with a message for the user.
  function parseRanges(text) {
    const value = String(text || "").trim();
    if (!value) throw new Error("Enter the pages to rotate, for example 1, 3-5.");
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
  // Ranges → sorted page numbers (1-based), each checked against the page count first,
  // so the expansion is never larger than the PDF.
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

  // Any angle → 0, 90, 180 or 270 (PDF rotations must be multiples of 90).
  const normalise = angle => ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  const stemOf = name => String(name || "document").replace(/\.pdf$/i, "") || "document";

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    outcome.clear();
    QCTools.clearFailure(form);
    if (!selected) return QCTools.show(form, "Choose a PDF first.", "error");
    const angle = Number(form.querySelector("#angle")?.value);
    if (!ANGLES[angle]) return QCTools.show(form, "Choose a rotation.", "error");
    const ranged = pagesMode?.value === "range";
    // Check the range's form before opening the file (the page count is checked after).
    let ranges = null;
    if (ranged) {
      try { ranges = parseRanges(rangeInput?.value); } catch (err) { return QCTools.show(form, err.message, "error"); }
    }

    busy = true;
    const button = form.querySelector("button[type=submit]");
    if (button) button.disabled = true;
    const progress = QCTools.progressUI(form);
    progress.start("Opening PDF…");
    QCTools.fileState(form, "processing");

    let rangeError = false;
    try {
      ({ PDFDocument, degrees } = await QCPdfLib.ready(form, QCTools.show));
      QCTools.show(form, "Opening PDF…");
      let doc;
      try {
        // The ignoreEncryption option is never set, so an encrypted PDF is refused, never rewritten.
        doc = await PDFDocument.load(new Uint8Array(await selected.arrayBuffer()), { updateMetadata: false });
      } catch (err) {
        const encrypted = /encrypt/i.test(err?.message || "");
        const error = new Error(encrypted
          ? "This PDF is encrypted or password-protected. Remove the protection and try again."
          : "This file is not a valid PDF or is damaged.");
        error.final = true;
        throw error;
      }
      const count = doc.getPageCount();
      if (count > MAX_PAGES) {
        const error = new Error(`This PDF has ${count} pages. Rotate up to ${MAX_PAGES} pages at a time (use Split PDF first).`);
        error.final = true;
        throw error;
      }
      let numbers;
      try {
        numbers = ranged ? pagesIn(ranges, count) : Array.from({ length: count }, (_, i) => i + 1);
      } catch (err) {
        rangeError = true;
        throw err;
      }

      const pages = doc.getPages();
      numbers.forEach((n, i) => {
        const page = pages[n - 1];
        // getRotation() includes a /Rotate inherited from the page tree; the new value is
        // set on the page itself, so it no longer depends on the inherited one.
        page.setRotation(degrees(normalise(page.getRotation().angle + angle)));
        progress.upload((i + 1) / numbers.length, `Rotated ${i + 1} of ${numbers.length} pages`);
      });
      QCTools.show(form, "Saving the PDF…");
      const bytes = await doc.save();
      const result = { blob: new Blob([bytes], { type: "application/pdf" }), filename: `${stemOf(selected.name)}-rotated.pdf` };

      progress.done();
      QCTools.fileState(form, "done");
      QCTools.show(form, QCTools.successText(result), "success");
      const which = numbers.length === count ? (count === 1 ? "The page was" : `All ${count} pages were`) : `${numbers.length} of ${count} pages were`;
      outcome.show(result, { facts: [`${which} rotated ${ANGLES[angle]} in your browser — nothing was uploaded`] });
    } catch (err) {
      progress.done();
      QCTools.fileState(form, "ready");
      if (rangeError) {
        QCTools.show(form, err.message, "error");
      } else {
        QCTools.failure(form, { message: err?.message || "Rotation failed." }, { retry: !err?.final });
      }
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  });
})();
