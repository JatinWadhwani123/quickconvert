// PDF → JPG / PNG, rendered in the browser with self-hosted pdf.js (the file
// never leaves the device). Used by pdf-to-jpg and pdf-to-png pages:
//   <form id="convertForm" data-format="jpeg|png">
import * as pdfjsLib from "/vendor/pdfjs/build/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/build/pdf.worker.min.mjs";

const form = document.getElementById("convertForm");
const format = form.dataset.format === "png" ? "png" : "jpeg";
const ext = format === "png" ? "png" : "jpg";
const MAX_PIXELS = 16_000_000; // keeps canvases within mobile browser limits
const MAX_PAGES = 300;
let selected = null;

const input = QCTools.dropzone(form, {
  kind: "pdf",
  multiple: false,
  onFiles: files => {
    selected = files[0];
    showSelection();
  }
});
// Result panel; Start over clears the chosen PDF.
const outcome = QCTools.resultUI(form, {
  onStartOver: () => {
    selected = null;
    showSelection();
  }
});
function showSelection() {
  QCTools.describe(form, selected ? [selected] : [], () => {
    selected = null;
    input.value = "";
    showSelection();
  });
}

/* ---------- tiny ZIP writer (stored entries) ---------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = encoder.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(local, nameBytes, data);

    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(8, 0x0800, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, data.length, true);
    header.setUint32(24, data.length, true);
    header.setUint16(28, nameBytes.length, true);
    header.setUint32(42, offset, true);
    central.push(header, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const size = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end], { type: "application/zip" });
}

const canvasToBlob = (canvas, type, quality) =>
  new Promise((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("Could not encode the image."))), type, quality));

const baseName = name => name.replace(/\.pdf$/i, "").replace(/[\/:*?"<>|]+/g, "-") || "document";

let busy = false;
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  outcome.clear();
  QCTools.clearFailure(form);
  if (!selected) return QCTools.show(form, "Choose a PDF first.", "error");

  busy = true;
  const button = form.querySelector("button[type=submit]");
  if (button) button.disabled = true;
  const progress = QCTools.progressUI(form);
  progress.start("Opening PDF…");
  QCTools.fileState(form, "processing");
  QCTools.show(form, "Opening PDF…");

  let task = null;
  try {
    const scale = Number(form.querySelector("#scale")?.value) || 2;
    task = pdfjsLib.getDocument({
      data: new Uint8Array(await selected.arrayBuffer()),
      isEvalSupported: false,
      cMapUrl: "/vendor/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/vendor/pdfjs/standard_fonts/",
      wasmUrl: "/vendor/pdfjs/wasm/"
    });
    const pdf = await task.promise;
    if (pdf.numPages > MAX_PAGES) throw new Error(`This PDF has ${pdf.numPages} pages. Convert up to ${MAX_PAGES} pages at a time (use Split PDF first).`);

    const stem = baseName(selected.name);
    const pad = String(pdf.numPages).length;
    const entries = [];
    for (let i = 1; i <= pdf.numPages; i += 1) {
      QCTools.show(form, `Rendering page ${i} of ${pdf.numPages}…`);
      const page = await pdf.getPage(i);
      let viewport = page.getViewport({ scale });
      const pixels = viewport.width * viewport.height;
      if (pixels > MAX_PIXELS) viewport = page.getViewport({ scale: scale * Math.sqrt(MAX_PIXELS / pixels) });

      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const context = canvas.getContext("2d", { alpha: format === "png" });
      if (format === "jpeg") {
        context.fillStyle = "#fff"; // JPEG has no transparency
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      await page.render({ canvasContext: context, canvas, viewport }).promise;
      const blob = await canvasToBlob(canvas, `image/${format}`, 0.92);
      entries.push({ name: `${stem}-page-${String(i).padStart(pad, "0")}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
      canvas.width = canvas.height = 0; // free memory early
      page.cleanup();
      progress.upload(i / pdf.numPages, `Converted ${i} of ${pdf.numPages} pages`);
    }

    const result = entries.length === 1
      ? { blob: new Blob([entries[0].data], { type: `image/${format}` }), filename: entries[0].name }
      : { blob: zip(entries), filename: `${stem}-${ext}.zip` };
    progress.done();
    QCTools.fileState(form, "done");
    QCTools.show(form, QCTools.successText(result), "success");
    const pages = pdf.numPages === 1 ? "1 page" : `${pdf.numPages} pages`;
    outcome.show(result, {
      facts: [
        `${pages} converted in your browser — nothing was uploaded`,
        ...(entries.length > 1 ? [`${entries.length} ${ext.toUpperCase()} images in the ZIP`] : [])
      ]
    });
  } catch (err) {
    progress.done();
    QCTools.fileState(form, "ready");
    const message = err?.name === "PasswordException"
      ? "This PDF is password-protected. Remove the password and try again."
      : err?.name === "InvalidPDFException"
        ? "This file is not a valid PDF or is damaged."
        : err?.message || "Conversion failed.";
    // A password-protected or damaged PDF will fail the same way again.
    QCTools.failure(form, { message }, { retry: !["PasswordException", "InvalidPDFException"].includes(err?.name) });
  } finally {
    if (task) task.destroy();
    busy = false;
    if (button) button.disabled = false;
  }
});
