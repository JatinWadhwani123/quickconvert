// Phase 4 Stage 4.5: very large photos are reduced in the browser before upload, so the
// server (Render Free: 0.1 CPU, 512 MB) handles at most 16 megapixels per image.
// Used by Image to PDF and Compress Image only.
// - Only JPEG, PNG and WebP over MAX_PIXELS are touched; anything else is sent unchanged,
//   byte for byte.
// - EXIF orientation is applied while decoding (createImageBitmap "from-image"), so the
//   resized image is upright and carries no orientation tag.
// - Images over SERVER_MAX_PIXELS are sent unchanged: the server refuses them with its
//   own clear message, and decoding them here could exhaust a phone's memory.
// - Any failure (no createImageBitmap, decode or encode error, a device reporting under
//   2 GB of memory) falls back to the original file. Never throws.
(() => {
  const MAX_PIXELS = 16_000_000;
  const SERVER_MAX_PIXELS = 60_000_000;
  const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
  const JPEG_WEBP_QUALITY = 0.92;

  const mp = pixels => (pixels / 1_000_000).toFixed(1);

  function lowMemory() {
    const gb = navigator.deviceMemory;
    return typeof gb === "number" && gb < 2;
  }

  async function encode(canvas, type) {
    return new Promise(resolve => canvas.toBlob(resolve, type, type === "image/png" ? undefined : JPEG_WEBP_QUALITY));
  }

  // Resolves { file, resized?: { name, from: [w, h], to: [w, h] }, fallback?: reason }.
  async function downscale(file) {
    if (!file || !TYPES.has(file.type)) return { file };
    if (typeof createImageBitmap !== "function") return { file, fallback: "unsupported" };
    if (lowMemory()) return { file, fallback: "low-memory" };
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      return { file, fallback: "decode" };
    }
    const canvas = document.createElement("canvas");
    try {
      const { width, height } = bitmap;
      const pixels = width * height;
      if (pixels <= MAX_PIXELS || pixels > SERVER_MAX_PIXELS) return { file };
      const scale = Math.sqrt(MAX_PIXELS / pixels);
      const to = [Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale))];
      canvas.width = to[0];
      canvas.height = to[1];
      const context = canvas.getContext("2d");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, to[0], to[1]);
      const blob = await encode(canvas, file.type);
      if (!blob || blob.type !== file.type) return { file, fallback: "encode" };
      const resized = new File([blob], file.name, { type: file.type, lastModified: file.lastModified });
      return { file: resized, resized: { name: file.name, from: [width, height], to } };
    } catch {
      return { file, fallback: "error" };
    } finally {
      bitmap.close();
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  // One image at a time (keeps memory low). Resolves { files, note }: note is "" when
  // nothing was resized, otherwise a sentence that says which images and by how much.
  async function prepare(files) {
    const out = [];
    const resized = [];
    for (const file of files) {
      const result = await downscale(file);
      out.push(result.file);
      if (result.resized) resized.push(result.resized);
    }
    if (!resized.length) return { files: out, note: "" };
    const lines = resized.map(r => `${r.name} ${r.from[0]} × ${r.from[1]} → ${r.to[0]} × ${r.to[1]} px (${mp(r.from[0] * r.from[1])} → ${mp(r.to[0] * r.to[1])} megapixels)`);
    const lead = resized.length === 1
      ? "This photo was over 16 megapixels, so it was reduced in your browser before upload:"
      : `${resized.length} photos were over 16 megapixels, so they were reduced in your browser before upload:`;
    return { files: out, note: `${lead} ${lines.join("; ")}.` };
  }

  window.QCDownscale = { MAX_PIXELS, SERVER_MAX_PIXELS, downscale, prepare };
})();
