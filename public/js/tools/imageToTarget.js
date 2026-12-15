// Compress image to 20 / 50 / 100 KB (Stage 5.7): runs entirely in the browser, nothing is uploaded.
// The page's form carries data-target-kb; the target is that many × 1,000 bytes, so the result also
// passes forms that count 1 KB as 1,024 bytes. Sizes on these pages are shown with 1 KB = 1,000 bytes.
// - A JPG already under the target is returned unchanged. Anything else is saved as JPG (most forms
//   accept it); transparent areas become white.
// - The search (search() below, also tested in Node with a fake encoder): one encode at the lowest
//   quality tells whether the target can be reached at the current size. If it can, the highest quality
//   that fits is found (the top quality first, then a short binary search). If it cannot, the width and
//   height shrink by the estimated factor and the round repeats. Fixed limits: at most 30 encodes, 4
//   shrink rounds, never below 160 px on the long edge (or the image's own size if it is smaller).
// - The result is only ever reported as under the target when the file really is; otherwise the page
//   says so and offers the smallest version as a separate, explicit download.
(function (root) {
  "use strict";

  const LIMITS = Object.freeze({
    qMin: 0.3, // lowest JPG quality tried
    qMax: 0.92, // highest JPG quality tried
    qualitySteps: 5, // binary-search steps after the lowest and highest quality
    maxRounds: 4, // shrink rounds
    maxTries: 30, // encodes in total
    minEdge: 160, // px, long edge
    workPixels: 16_000_000, // the working size is capped at 16 megapixels (as in Stage 4.5)
    maxPixels: 40_000_000, // larger images are refused
    lowMemoryPixels: 16_000_000, // on devices reporting under 2 GB of memory
    maxFileBytes: 15 * 1024 * 1024 // the same 15 MB limit as Compress Image
  });

  const cancelled = () => Object.assign(new Error("Canceled."), { name: "AbortError", cancelled: true });
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));

  // Shrinks w × h so the long edge becomes `long` (never below 1 px).
  function scaleTo(w, h, long) {
    const s = long / Math.max(w, h);
    return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  }

  // The working size: the image's own size, capped at LIMITS.workPixels.
  function startSize(width, height) {
    const pixels = width * height;
    if (pixels <= LIMITS.workPixels) return [width, height];
    const s = Math.sqrt(LIMITS.workPixels / pixels);
    return [Math.max(1, Math.floor(width * s)), Math.max(1, Math.floor(height * s))];
  }

  // encode(w, h, quality) → Promise<Blob-like with .size>. Resolves
  // { ok: true, blob, size, width, height, quality, tries } with the highest quality that fits, or
  // { ok: false, ...the smallest version made, tries } when the limits are reached first.
  async function search({ width, height, target, encode, onStep = () => {}, signal }) {
    const minEdge = Math.min(LIMITS.minEdge, Math.max(width, height));
    let w = width;
    let h = height;
    let tries = 0;
    let smallest = null;
    const at = async quality => {
      if (signal?.aborted) throw cancelled();
      tries += 1;
      onStep({ tries, width: w, height: h, quality });
      const blob = await encode(w, h, quality);
      if (signal?.aborted) throw cancelled();
      const r = { blob, size: blob.size, width: w, height: h, quality };
      if (!smallest || r.size < smallest.size) smallest = r;
      return r;
    };
    for (let round = 0; ; round += 1) {
      const low = await at(LIMITS.qMin);
      if (low.size <= target) {
        let fit = low;
        const high = tries < LIMITS.maxTries ? await at(LIMITS.qMax) : null;
        if (high && high.size <= target) {
          fit = high;
        } else {
          let lo = LIMITS.qMin;
          let hi = LIMITS.qMax;
          for (let i = 0; i < LIMITS.qualitySteps && tries < LIMITS.maxTries; i += 1) {
            const mid = Math.round((lo + hi) * 50) / 100;
            if (mid <= lo || mid >= hi) break;
            const r = await at(mid);
            if (r.size <= target) { fit = r; lo = mid; } else { hi = mid; }
          }
        }
        return { ok: true, ...fit, tries };
      }
      const long = Math.max(w, h);
      if (round >= LIMITS.maxRounds || long <= minEdge || tries >= LIMITS.maxTries) break;
      const factor = Math.min(0.95, Math.max(0.2, Math.sqrt(target / low.size) * 0.75));
      [w, h] = scaleTo(w, h, Math.max(minEdge, Math.floor(long * factor)));
    }
    return { ok: false, ...smallest, tries };
  }

  // Sizes as shown on these pages: 1 KB = 1,000 bytes, with the exact byte count.
  const kb = bytes => (bytes < 1000 ? `${bytes} bytes` : `${(bytes / 1000).toFixed(1)} KB`);
  const exact = bytes => `${bytes.toLocaleString("en-US")} bytes`;
  const sized = bytes => (bytes < 1000 ? exact(bytes) : `${kb(bytes)} (${exact(bytes)})`);
  const targetBytes = targetKb => targetKb * 1000;

  // photo.png → photo-20kb.jpg (the original extension is kept only for an unchanged file).
  function outputName(name, targetKb, ext = "jpg") {
    const stem = String(name || "image").replace(/\.[^.]*$/, "").trim() || "image";
    return `${stem}-${targetKb}kb.${ext}`;
  }

  // Result lines for a successful search (all from the real output).
  function resultLines({ size, width, height, quality, from, targetKb, convertedFrom }) {
    const lines = [`Your image is ${sized(size)}: under ${targetKb} KB`, `${width} × ${height} px, JPG quality ${Math.round(quality * 100)}%`];
    if (from && (from[0] !== width || from[1] !== height)) {
      lines.push(`To reach ${targetKb} KB, the image was reduced from ${from[0]} × ${from[1]} px to ${width} × ${height} px.`);
    }
    if (convertedFrom) lines.push("Saved as JPG (most forms accept JPG).");
    if (convertedFrom === "PNG" || convertedFrom === "WebP") lines.push("Transparent areas, if any, became white.");
    return lines;
  }

  // The message when the target was not reached (no automatic download).
  function notReachedText({ size, width, height, targetKb }) {
    const larger = targetKb === 20 ? "the 50 KB page" : targetKb === 50 ? "the 100 KB page" : null;
    return `We couldn't get this image under ${targetKb} KB. The smallest version we could make is ${kb(size)} (${width} × ${height} px). `
      + `Try cropping it first${larger ? `, or use ${larger} if your form allows it` : ""}.`;
  }

  const api = { LIMITS, search, startSize, scaleTo, outputName, resultLines, notReachedText, targetBytes, kb, sized };
  if (typeof module === "object" && module.exports) {
    module.exports = api;
    return;
  }
  root.QCTarget = api;

  /* ------------------------------------------------------------- the page */
  const form = document.querySelector("form[data-target-kb]");
  const QC = root.QCTools;
  if (!form || !QC) return;
  // Read when the form is submitted (the page sets it once; tests set a tiny one to reach the not-reached path).
  const targetOf = () => Number(form.dataset.targetKb);
  if (!Number.isInteger(targetOf()) || targetOf() <= 0) return;

  const READ_ERROR = "We couldn't read this image in your browser. Try a JPG or PNG.";
  const TYPE_NAMES = { "image/jpeg": "JPG", "image/png": "PNG", "image/webp": "WebP" };
  const lowMemory = () => typeof navigator.deviceMemory === "number" && navigator.deviceMemory < 2;

  let selected = null;
  let job = null; // { controller, id } of the search in progress
  let jobs = 0;

  const input = QC.dropzone(form, {
    kind: "image",
    multiple: false,
    maxFileBytes: () => LIMITS.maxFileBytes,
    onFiles: files => {
      // Choosing another file during a search stops that search; the new file is then ready.
      if (job) job.controller.abort("replaced");
      hideAnyway();
      selected = files[0] || null;
      showSelection();
    }
  });
  const outcome = QC.resultUI(form, { onStartOver: () => { hideAnyway(); selected = null; showSelection(); } });
  function showSelection() {
    QC.describe(form, selected ? [selected] : [], () => {
      if (job) job.controller.abort("replaced");
      selected = null;
      input.value = "";
      showSelection();
    });
  }

  const button = form.querySelector("button[type=submit]");
  function cancelButton() {
    let cancel = form.querySelector(".qc-cancel");
    if (!cancel) {
      cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "qc-cancel";
      cancel.textContent = "Cancel";
      cancel.hidden = true;
      cancel.addEventListener("click", () => {
        if (cancel.disabled || !job) return;
        cancel.disabled = true;
        job.controller.abort("cancel");
      });
      const anchor = form.querySelector(".qc-progress-label") || form.querySelector(".progress");
      if (anchor) anchor.after(cancel); else form.append(cancel);
    }
    return cancel;
  }

  // A "download anyway" button for the smallest version when the target was not reached. It uses the
  // tool pages' existing secondary-button style (.qc-restore), which ignores [hidden], so it is added
  // and removed rather than hidden.
  function anywayButton(label, onClick) {
    hideAnyway();
    const anyway = document.createElement("button");
    anyway.type = "button";
    anyway.className = "qc-restore qc-target-anyway";
    anyway.textContent = label;
    anyway.addEventListener("click", onClick);
    const status = form.querySelector(".qc-tool-status");
    if (status) status.after(anyway); else form.append(anyway);
    return anyway;
  }
  function hideAnyway() {
    form.querySelector(".qc-target-anyway")?.remove();
  }

  async function isJpeg(file) {
    const head = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }

  // Shows the result panel; its size line uses this page's 1,000-byte KB.
  function showResult(result, facts, note) {
    outcome.show(result, note ? { facts, note } : { facts });
    const meta = form.querySelector(".qc-result-meta");
    if (meta) meta.textContent = `JPG · ${kb(result.blob.size)}`;
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (job) return;
    outcome.clear();
    QC.clearFailure(form);
    hideAnyway();
    if (!selected) return QC.show(form, "Choose an image first.", "error");

    const file = selected;
    const targetKb = targetOf();
    const target = targetBytes(targetKb);
    const id = ++jobs;
    job = { controller: new AbortController(), id };
    const { signal } = job.controller;
    if (button) button.disabled = true;
    const progress = QC.progressUI(form);
    const cancel = cancelButton();
    cancel.disabled = false;
    cancel.hidden = false;
    QC.fileState(form, "processing");
    progress.start("Reading the image…");
    progress.processing("Reading the image…");
    QC.show(form, "Reading the image…");

    let bitmap = null;
    const canvas = document.createElement("canvas");
    try {
      const jpeg = await isJpeg(file);
      if (jpeg && file.size <= target) {
        const result = { blob: file.slice(0, file.size, "image/jpeg"), filename: outputName(file.name, targetKb) };
        progress.done();
        QC.fileState(form, "done");
        QC.show(form, `Your image is already ${sized(file.size)}: under ${targetKb} KB. Nothing was changed.`, "success");
        showResult(result, [`Your image is ${sized(file.size)}: under ${targetKb} KB`, "Nothing was changed: this is your original file."]);
        return;
      }

      if (typeof createImageBitmap !== "function") throw Object.assign(new Error(READ_ERROR), { final: true });
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      } catch {
        throw Object.assign(new Error(READ_ERROR), { final: true });
      }
      if (signal.aborted) throw cancelled();
      const pixels = bitmap.width * bitmap.height;
      const cap = lowMemory() ? LIMITS.lowMemoryPixels : LIMITS.maxPixels;
      if (pixels > cap) {
        throw Object.assign(new Error(`This image is ${(pixels / 1e6).toFixed(1)} megapixels, which is too large to process on this device. `
          + `Try a photo under ${cap / 1e6} megapixels.`), { final: true });
      }

      const from = [bitmap.width, bitmap.height];
      const [w0, h0] = startSize(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      let drawn = "";
      const encode = async (w, h, quality) => {
        await pause(); // the page stays responsive: Cancel and choosing another file work between encodes
        if (drawn !== `${w}x${h}`) {
          canvas.width = w;
          canvas.height = h;
          context.fillStyle = "#fff"; // JPG has no transparency
          context.fillRect(0, 0, w, h);
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = "high";
          context.drawImage(bitmap, 0, 0, w, h);
          drawn = `${w}x${h}`;
        }
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
        if (!blob) throw Object.assign(new Error(READ_ERROR), { final: true });
        return blob;
      };
      const found = await search({
        width: w0,
        height: h0,
        target,
        encode,
        signal,
        onStep: ({ tries, width, height, quality }) => {
          const text = `Trying ${width} × ${height} px at quality ${Math.round(quality * 100)}% (step ${tries})…`;
          progress.processing(text);
          QC.show(form, text);
        }
      });

      progress.done();
      const convertedFrom = jpeg ? null : (TYPE_NAMES[file.type] || "another format");
      const result = { blob: found.blob, filename: outputName(file.name, targetKb) };
      if (found.ok) {
        QC.fileState(form, "done");
        const lines = resultLines({ ...found, from, targetKb, convertedFrom });
        QC.show(form, `Done: ${result.filename} is ${sized(found.size)}, under ${targetKb} KB. Your download should start automatically.`, "success");
        showResult(result, [...lines, "Made in your browser — nothing was uploaded. Camera details and location data were not copied."]);
      } else {
        QC.fileState(form, "ready");
        QC.show(form, notReachedText({ ...found, targetKb }), "error");
        anywayButton(`Download the ${kb(found.size)} version anyway`, () => {
          hideAnyway();
          showResult(result, [
            `Your image is ${sized(found.size)}: above ${targetKb} KB`,
            `${found.width} × ${found.height} px, JPG quality ${Math.round(found.quality * 100)}%`,
            ...(convertedFrom ? ["Saved as JPG (most forms accept JPG)."] : [])
          ], `This version is above ${targetKb} KB. Check your form's limit before you upload it.`);
        });
      }
    } catch (err) {
      progress.done();
      QC.fileState(form, "ready");
      if (err?.cancelled || signal.aborted) {
        if (signal.reason !== "replaced") {
          QC.show(form, "Canceled. Your image is still selected.", "info");
          input.focus();
        }
      } else {
        QC.failure(form, { message: err?.message || READ_ERROR }, { retry: !err?.final });
      }
    } finally {
      bitmap?.close();
      canvas.width = 0;
      canvas.height = 0;
      if (job?.id === id) job = null;
      cancel.hidden = true;
      if (button) button.disabled = false;
    }
  });
})(typeof window !== "undefined" ? window : globalThis);
