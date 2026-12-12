const { describe, it, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");

// This file runs the server inside the test-runner process, which also holds pdf.js, mammoth, sharp
// and the test's own large buffers. The job pool's memory watchdog measures the WHOLE process, so at
// the Free-plan default (400 MB) the runner's own memory can stop a small job late in the file
// (Stage 4.7: "keeps UTF-8 file names" got 422 FILE_TOO_COMPLEX at 418 MB). This file checks what the
// tools produce; the Free-plan memory behaviour is tested in a separate server process (test/memory/).
// Test-only: production limits are unchanged.
process.env.JOB_MEMORY_LIMIT_MB ??= "600";

const { startServer, upload, uploadsLeft, fixtures, MIME, readZip } = require("./helpers");
const sharp = require("sharp");
const mammoth = require("mammoth");
const { PDFDocument } = require("pdf-lib");

let server;
let base;

async function pdfText(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 });
  const doc = await task.promise;
  let text = "";
  for (let i = 1; i <= doc.numPages; i += 1) {
    const content = await (await doc.getPage(i)).getTextContent();
    text += content.items.map(item => item.str).join(" ") + "\n";
  }
  const pages = doc.numPages;
  await task.destroy();
  return { text, pages };
}

function assertNoInternals(res) {
  const raw = res.body.toString();
  assert.doesNotMatch(raw, /uploads[\\/]|[A-Z]:\\|node_modules|at .+\.js:\d+/, "response must not leak paths or stacks");
}

before(async () => {
  ({ base, close: server } = await startServer());
});

after(async () => {
  await server();
  await require("../services/jobPool").getPool().close();
});

afterEach(async () => {
  assert.deepEqual(await uploadsLeft(), [], "temporary files must be deleted after every request");
});

describe("Image → PDF (/convert)", () => {
  it("combines JPG, transparent PNG and WebP into one valid PDF", async () => {
    const res = await upload(base, "/convert", [
      { data: await fixtures.jpeg(), type: MIME.jpeg, name: "photo.jpg", field: "files" },
      { data: await fixtures.transparentPng(), type: MIME.png, name: "logo.png", field: "files" },
      { data: await fixtures.webp(), type: MIME.webp, name: "banner.webp", field: "files" }
    ]);
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.pdf);
    assert.match(res.filename, /\.pdf$/);
    assert.equal((await PDFDocument.load(res.body)).getPageCount(), 3);
  });

  it("fits a tall image inside an A4 page instead of cropping it", async () => {
    const tall = await sharp({ create: { width: 1080, height: 2400, channels: 3, background: "#888" } }).jpeg().toBuffer();
    const res = await upload(base, "/convert", [{ data: tall, type: MIME.jpeg, name: "screenshot.jpg" }], { pageSize: "a4", margin: "small" });
    assert.equal(res.status, 200);
    const page = (await PDFDocument.load(res.body)).getPage(0);
    assert.deepEqual(page.getSize(), { width: 595.28, height: 841.89 });
  });

  it("rejects a non-image with a clear 400", async () => {
    const res = await upload(base, "/convert", [{ data: Buffer.from("not an image"), type: MIME.png, name: "fake.png" }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "INVALID_FILE_TYPE");
  });
});
// P28-01b: Image→PDF embeds an upright JPEG's original bytes undecoded (pdf-lib reads
// only the header), so a truncated JPEG used to produce a PDF (200) with a broken
// image. Every format is now checked before it is embedded; valid output is unchanged.
describe("Damaged and valid images on Image → PDF (P28-01b)", () => {
  const { PDFRawStream, PDFName } = require("pdf-lib");
  const noisy = (width, height, channels = 3) => sharp({
    create: { width, height, channels, noise: { type: "gaussian", mean: 128, sigma: 30 } }
  });
  const formats = {
    jpeg: { make: () => noisy(1200, 900).jpeg({ quality: 90 }).toBuffer(), type: MIME.jpeg, ext: "jpg" },
    "progressive jpeg": { make: () => noisy(1200, 900).jpeg({ quality: 90, progressive: true }).toBuffer(), type: MIME.jpeg, ext: "jpg" },
    png: { make: () => noisy(600, 400, 4).png().toBuffer(), type: MIME.png, ext: "png" },
    webp: { make: () => noisy(600, 400).webp({ quality: 80 }).toBuffer(), type: MIME.webp, ext: "webp" }
  };
  const truncate = (buffer, fraction) => buffer.subarray(0, Math.floor(buffer.length * fraction));
  const asFile = (format, data, name = "photo") => ({ data, type: formats[format].type, name: `${name}.${formats[format].ext}`, field: "files" });

  // The image XObjects inside a PDF, with their raw (still encoded) bytes.
  async function embeddedImages(pdf) {
    const doc = await PDFDocument.load(pdf);
    const images = [];
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
      images.push({ filter: String(object.dict.get(PDFName.of("Filter"))), hasSMask: object.dict.has(PDFName.of("SMask")), bytes: Buffer.from(object.contents) });
    }
    return images;
  }

  function assertDamagedResponse(res) {
    assert.equal(res.status, 422, res.body.toString());
    assert.equal(res.json.error.code, "INVALID_IMAGE");
    assert.equal(res.json.error.message, "The image could not be read. It may be damaged or incomplete.");
    assert.deepEqual(Object.keys(res.json.error).sort(), ["code", "message"], "only code and message are sent");
    assertNoInternals(res);
    assert.doesNotMatch(res.body.toString(), /vips|libpng|webp:|premature|stack|detail/i, "no library wording in the response");
  }

  for (const format of Object.keys(formats)) {
    for (const fraction of [0.5, 0.9]) {
      it(`${format} truncated to ${fraction * 100}% → 422 INVALID_IMAGE, no PDF, no internals`, async () => {
        const res = await upload(base, "/convert", [asFile(format, truncate(await formats[format].make(), fraction))]);
        assertDamagedResponse(res);
      });
    }
  }

  it("one damaged JPEG among valid photos fails the whole request, with no PDF", async () => {
    const good = await formats.jpeg.make();
    const res = await upload(base, "/convert", [asFile("jpeg", good, "a"), asFile("jpeg", truncate(good, 0.9), "b"), asFile("png", await formats.png.make(), "c")]);
    assertDamagedResponse(res);
    assert.notEqual(res.type, MIME.pdf);
  });

  it("valid JPEG, progressive JPEG, PNG and WebP each give a one-page PDF", async () => {
    for (const format of Object.keys(formats)) {
      const res = await upload(base, "/convert", [asFile(format, await formats[format].make())]);
      assert.equal(res.status, 200, `${format}: ${res.body.toString().slice(0, 200)}`);
      assert.equal(res.type, MIME.pdf);
      assert.equal((await PDFDocument.load(res.body)).getPageCount(), 1);
    }
  });

  it("embeds a valid upright JPEG byte-for-byte (baseline and progressive)", async () => {
    for (const format of ["jpeg", "progressive jpeg"]) {
      const original = await formats[format].make();
      const res = await upload(base, "/convert", [asFile(format, original)]);
      assert.equal(res.status, 200);
      const jpegs = (await embeddedImages(res.body)).filter(image => image.filter === "/DCTDecode");
      assert.equal(jpegs.length, 1);
      assert.ok(jpegs[0].bytes.equals(original), `${format}: the embedded JPEG must be the uploaded bytes`);
    }
  });

  it("keeps a transparent PNG's alpha channel (soft mask) in the PDF", async () => {
    const res = await upload(base, "/convert", [{ data: await fixtures.transparentPng(), type: MIME.png, name: "logo.png", field: "files" }]);
    assert.equal(res.status, 200);
    assert.ok((await embeddedImages(res.body)).some(image => image.hasSMask), "the PNG must keep its transparency");
  });

  it("still rotates an EXIF-rotated JPEG (re-encoded, as before)", async () => {
    const rotated = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#c33" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const res = await upload(base, "/convert", [{ data: rotated, type: MIME.jpeg, name: "phone.jpg", field: "files" }]);
    assert.equal(res.status, 200);
    assert.deepEqual((await PDFDocument.load(res.body)).getPage(0).getSize(), { width: 200, height: 300 }, "the page follows the rotated image");
    assert.ok(!(await embeddedImages(res.body)).some(image => image.bytes.equals(rotated)), "a rotated JPEG is re-encoded, not embedded as uploaded");
  });

  it("refuses unsupported formats at the upload check (GIF by extension, text named .jpg by content)", async () => {
    const gif = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#09c" } }).gif().toBuffer();
    for (const [file, code] of [[{ data: gif, type: "image/gif", name: "anim.gif", field: "files" }, "INVALID_EXTENSION"], [{ data: Buffer.from("plain text"), type: MIME.jpeg, name: "fake.jpg", field: "files" }, "INVALID_FILE_TYPE"]]) {
      const res = await upload(base, "/convert", [file]);
      assert.equal(res.status, 400, `${file.name}: ${res.body.toString().slice(0, 200)}`);
      assert.equal(res.json.error.code, code);
      assertNoInternals(res);
    }
  });
});

describe("Image compressor (/compress-image)", () => {
  it("returns a smaller JPEG with the right name and type", async () => {
    const input = await fixtures.jpeg(1600, 1200);
    const res = await upload(base, "/compress-image", [{ data: input, type: MIME.jpeg, name: "holiday photo.jpg" }], { quality: "60" });
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.jpeg);
    assert.equal(res.filename, "holiday-photo-compressed.jpg");
    assert.ok(res.body.length < input.length, "output must be smaller");
    assert.equal((await sharp(res.body).metadata()).format, "jpeg");
  });

  it("keeps PNG transparency instead of turning it black", async () => {
    const res = await upload(base, "/compress", [{ data: await fixtures.transparentPng(), type: MIME.png, name: "logo.png" }]);
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.png);
    const { data, info } = await sharp(res.body).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 4);
    assert.equal(data[3], 0, "first pixel must stay fully transparent");
  });

  it("flattens transparency onto white when converting PNG to JPEG", async () => {
    const res = await upload(base, "/compress-image", [{ data: await fixtures.transparentPng(), type: MIME.png, name: "logo.png" }], { format: "jpeg" });
    assert.equal(res.status, 200);
    const pixel = await sharp(res.body).raw().toBuffer();
    assert.ok(pixel[0] > 240 && pixel[1] > 240 && pixel[2] > 240, "background must be white");
  });

  it("never returns a bigger file than the original", async () => {
    const tiny = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#fff" } }).jpeg({ quality: 30 }).toBuffer();
    const res = await upload(base, "/compress-image", [{ data: tiny, type: MIME.jpeg, name: "t.jpg" }], { quality: "95" });
    assert.equal(res.status, 200);
    assert.ok(res.body.length <= tiny.length);
  });

  it("validates quality", async () => {
    const res = await upload(base, "/compress-image", [{ data: await fixtures.jpeg(), type: MIME.jpeg, name: "a.jpg" }], { quality: "500" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "INVALID_QUALITY");
  });
});

describe("Image resizer (/resize-image)", () => {
  const cases = [
    [{ mode: "fit", width: "400", height: "400" }, [400, 300]],
    [{ mode: "exact", width: "300", height: "100" }, [300, 100]],
    [{ mode: "cover", width: "200", height: "200" }, [200, 200]],
    [{ mode: "percent", percent: "50" }, [400, 300]]
  ];
  for (const [fields, [width, height]] of cases) {
    it(`${fields.mode} mode produces ${width}×${height}`, async () => {
      const res = await upload(base, "/resize-image", [{ data: await fixtures.jpeg(800, 600), type: MIME.jpeg, name: "a.jpg" }], fields);
      assert.equal(res.status, 200);
      const meta = await sharp(res.body).metadata();
      assert.deepEqual([meta.width, meta.height], [width, height]);
      assert.equal(res.filename, `a-${width}x${height}.jpg`);
    });
  }

  it("keeps the input format (WebP stays WebP)", async () => {
    const res = await upload(base, "/resize-image", [{ data: await fixtures.webp(), type: MIME.webp, name: "b.webp" }], { mode: "percent", percent: "50" });
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.webp);
  });

  it("refuses absurd output sizes", async () => {
    const res = await upload(base, "/resize-image", [{ data: await fixtures.jpeg(), type: MIME.jpeg, name: "a.jpg" }], { mode: "exact", width: "10000", height: "10000" });
    assert.equal(res.status, 400);
  });
});

// P28-01a: a damaged image used to reach the user as "500 INTERNAL_SERVER_ERROR".
// The header is intact, so the upload check and the metadata read accept the file;
// only the full decode notices the damage (PHASE_2_8_REPORT.md §11).
describe("Damaged images on Compress and Resize (P28-01a)", () => {
  const noisy = (width, height, channels = 3) => sharp({
    create: { width, height, channels, noise: { type: "gaussian", mean: 128, sigma: 30 } }
  });
  const truncate = (buffer, fraction) => buffer.subarray(0, Math.floor(buffer.length * fraction));
  const damaged = {
    jpeg: async () => noisy(1200, 900).jpeg({ quality: 90 }).toBuffer(),
    png: async () => noisy(600, 400, 4).png().toBuffer(),
    webp: async () => noisy(600, 400).webp({ quality: 80 }).toBuffer()
  };
  const routes = [["/compress-image", {}], ["/resize-image", { mode: "percent", percent: "50" }]];

  for (const [route, fields] of routes) {
    for (const [format, make] of Object.entries(damaged)) {
      for (const fraction of [0.5, 0.9]) {
        it(`${route}: ${format} truncated to ${fraction * 100}% → 422 INVALID_IMAGE, no internals`, async () => {
          const data = truncate(await make(), fraction);
          const res = await upload(base, route, [{ data, type: MIME[format], name: `broken.${format === "jpeg" ? "jpg" : format}` }], fields);
          assert.equal(res.status, 422, res.body.toString());
          assert.equal(res.json.error.code, "INVALID_IMAGE");
          assert.equal(res.json.error.message, "The image could not be read. It may be damaged or incomplete.");
          assert.deepEqual(Object.keys(res.json.error).sort(), ["code", "message"], "only code and message are sent");
          assertNoInternals(res);
          assert.doesNotMatch(res.body.toString(), /vips|libpng|webp:|premature|stack|detail/i, "no library wording in the response");
        });
      }
    }
  }

  it("still compresses and resizes the same images when they are intact", async () => {
    for (const [format, make] of Object.entries(damaged)) {
      const data = await make();
      for (const [route, fields] of routes) {
        const res = await upload(base, route, [{ data, type: MIME[format], name: `ok.${format === "jpeg" ? "jpg" : format}` }], fields);
        assert.equal(res.status, 200, `${route} ${format}: ${res.body.toString().slice(0, 200)}`);
        assert.equal((await sharp(res.body).metadata()).format, format);
      }
    }
  });
});

describe("PDF compressor (/compress-pdf-file)", () => {
  it("really reduces an image-heavy PDF and keeps it valid", async () => {
    const input = await fixtures.imagePdf();
    const res = await upload(base, "/compress-pdf-file", [{ data: input, type: MIME.pdf, name: "scan.pdf" }], { level: "recommended" });
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.pdf);
    assert.equal(res.filename, "scan-compressed.pdf");
    assert.ok(res.body.length < input.length * 0.7, `expected ≥30% smaller: ${input.length} → ${res.body.length}`);
    assert.equal((await PDFDocument.load(res.body)).getPageCount(), 2);
    assert.ok(res.stats.outputBytes < res.stats.inputBytes);
  });

  it("extreme compresses more than low", async () => {
    const input = await fixtures.imagePdf();
    const low = await upload(base, "/compress-pdf-file", [{ data: input, type: MIME.pdf, name: "a.pdf" }], { level: "low" });
    const extreme = await upload(base, "/compress-pdf-file", [{ data: input, type: MIME.pdf, name: "a.pdf" }], { level: "extreme" });
    assert.ok(extreme.body.length < low.body.length);
  });

  it("never returns a larger file for an already-optimised PDF", async () => {
    const input = await fixtures.textPdf(1);
    const res = await upload(base, "/compress-pdf-file", [{ data: input, type: MIME.pdf, name: "t.pdf" }]);
    assert.equal(res.status, 200);
    assert.ok(res.body.length <= input.length);
  });

  const bad = [
    ["password-protected", () => fixtures.encryptedPdf(), 400, "PDF_ENCRYPTED"],
    ["corrupt", async () => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(300, 65)]), 422, "INVALID_PDF"],
    ["empty", async () => Buffer.alloc(0), 400, "EMPTY_FILE"],
    ["text renamed .pdf", async () => Buffer.from("just some text"), 400, "INVALID_FILE_TYPE"]
  ];
  for (const [label, make, status, code] of bad) {
    it(`${label} PDF → ${status} ${code}`, async () => {
      const res = await upload(base, "/compress-pdf-file", [{ data: await make(), type: MIME.pdf, name: "x.pdf" }]);
      assert.equal(res.status, status);
      assert.equal(res.json.error.code, code);
      assertNoInternals(res);
    });
  }

  it("rejects an unknown level", async () => {
    const res = await upload(base, "/compress-pdf-file", [{ data: await fixtures.textPdf(1), type: MIME.pdf, name: "t.pdf" }], { level: "max" });
    assert.equal(res.status, 400);
  });
});

describe("Merge PDF (/merge)", () => {
  it("merges in upload order", async () => {
    const res = await upload(base, "/merge", [
      { data: await fixtures.textPdf(2), type: MIME.pdf, name: "a.pdf" },
      { data: await fixtures.textPdf(3), type: MIME.pdf, name: "b.pdf" }
    ], {}, { field: "files" });
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.pdf);
    assert.equal(res.filename, "merged.pdf");
    assert.equal((await PDFDocument.load(res.body)).getPageCount(), 5);
  });

  it("needs at least two files", async () => {
    const res = await upload(base, "/merge", [{ data: await fixtures.textPdf(1), type: MIME.pdf, name: "a.pdf" }], {}, { field: "files" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "NOT_ENOUGH_FILES");
  });

  it("names the encrypted file in the error", async () => {
    const res = await upload(base, "/merge", [
      { data: await fixtures.textPdf(1), type: MIME.pdf, name: "ok.pdf" },
      { data: await fixtures.encryptedPdf(), type: MIME.pdf, name: "locked.pdf" }
    ], {}, { field: "files" });
    assert.equal(res.status, 400);
    assert.match(res.json.error.message, /locked\.pdf/);
  });
});

describe("Split PDF (/split)", () => {
  it("extracts selected pages into one PDF", async () => {
    const res = await upload(base, "/split", [{ data: await fixtures.textPdf(5), type: MIME.pdf, name: "book.pdf" }], { mode: "extract", pages: "1,3-4" });
    assert.equal(res.status, 200);
    assert.equal((await PDFDocument.load(res.body)).getPageCount(), 3);
  });

  it("splits by ranges into a ZIP of PDFs", async () => {
    const res = await upload(base, "/split", [{ data: await fixtures.textPdf(5), type: MIME.pdf, name: "book.pdf" }], { mode: "ranges", pages: "1-2,3,4-5" });
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.zip);
    assert.equal(res.filename, "book-split.zip");
    const entries = readZip(res.body);
    assert.deepEqual(entries.map(entry => entry.name), ["book-pages-1-2.pdf", "book-pages-3.pdf", "book-pages-4-5.pdf"]);
    const counts = await Promise.all(entries.map(async entry => (await PDFDocument.load(entry.data)).getPageCount()));
    assert.deepEqual(counts, [2, 1, 2]);
  });

  it("splits every N pages", async () => {
    const res = await upload(base, "/split", [{ data: await fixtures.textPdf(5), type: MIME.pdf, name: "b.pdf" }], { mode: "every", every: "2" });
    assert.equal(readZip(res.body).length, 3);
  });

  it("requires a page selection instead of silently returning page 1", async () => {
    const res = await upload(base, "/split", [{ data: await fixtures.textPdf(3), type: MIME.pdf, name: "b.pdf" }], { mode: "extract" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "PAGE_RANGE_REQUIRED");
  });

  it("rejects a huge range immediately (no CPU burn)", async () => {
    const started = Date.now();
    const res = await upload(base, "/split", [{ data: await fixtures.textPdf(3), type: MIME.pdf, name: "b.pdf" }], { mode: "extract", pages: "1-30000000" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "PAGE_OUT_OF_RANGE");
    assert.ok(Date.now() - started < 3000);
  });
});

describe("PDF → Word (/api/pdf-to-word)", () => {
  it("converts every PDF in a 40-file corpus that broke the old pdf-parse engine", async () => {
    let failures = 0;
    for (let i = 0; i < 20; i += 1) {
      for (const objectStreams of [true, false]) {
        const res = await upload(base, "/api/pdf-to-word", [{ data: await fixtures.textPdf(1 + (i % 3), { objectStreams }), type: MIME.pdf, name: `c${i}.pdf` }]);
        if (res.status !== 200) failures += 1;
      }
    }
    assert.equal(failures, 0);
  });

  it("produces a valid DOCX with the text, headings and page breaks", async () => {
    const res = await upload(base, "/api/pdf-to-word", [{ data: await fixtures.textPdf(2), type: MIME.pdf, name: "report.pdf" }]);
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.docx);
    assert.equal(res.filename, "report.docx");
    const { value } = await mammoth.extractRawText({ buffer: res.body });
    assert.match(value, /Chapter 1/);
    assert.match(value, /body text on page 2/);
    const { value: html } = await mammoth.convertToHtml({ buffer: res.body });
    assert.match(html, /<h1><strong>Chapter 1<\/strong><\/h1>/, "large bold text becomes a bold heading");
    assert.match(html, /<p>This is body text on page 1\. QuickConvert test document\. Second line/, "wrapped lines join into one paragraph");
  });

  it("explains that scanned PDFs need OCR", async () => {
    const doc = await PDFDocument.create();
    const jpg = await doc.embedJpg(await fixtures.jpeg(200, 200));
    doc.addPage([200, 200]).drawImage(jpg, { x: 0, y: 0, width: 200, height: 200 });
    const res = await upload(base, "/api/pdf-to-word", [{ data: Buffer.from(await doc.save()), type: MIME.pdf, name: "scan.pdf" }]);
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, "NO_TEXT_LAYER");
  });

  it("reports password-protected PDFs", async () => {
    const res = await upload(base, "/api/pdf-to-word", [{ data: await fixtures.encryptedPdf(), type: MIME.pdf, name: "x.pdf" }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "PDF_ENCRYPTED");
  });
});

describe("Word → PDF (/api/word-to-pdf)", () => {
  it("keeps headings, lists, tables and text without injecting a header", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: await fixtures.docx(), type: MIME.docx, name: "Quarterly report.docx" }]);
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.pdf);
    assert.equal(res.filename, "Quarterly-report.pdf");
    const { text, pages } = await pdfText(res.body);
    for (const expected of ["Quarterly Report", "Bold lead.", "First bullet", "Region", "Revenue", "₹ 1,20,000", "Filler paragraph 60"]) {
      assert.ok(text.includes(expected), `missing "${expected}"`);
    }
    assert.ok(!text.includes("QuickConvert Word to PDF"), "no injected header");
    assert.ok(pages >= 2);
  });

  it("renders Hindi (Devanagari) instead of crashing", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: await fixtures.docx({ hindi: true }), type: MIME.docx, name: "hi.docx" }]);
    assert.equal(res.status, 200);
    const { text } = await pdfText(res.body);
    assert.match(text, /[ऀ-ॿ]{3,}/);
  });

  it("replaces emoji/CJK it cannot draw and says so", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: await fixtures.docx({ emoji: true }), type: MIME.docx, name: "e.docx" }]);
    assert.equal(res.status, 200);
    assert.match(res.notice, /could not be drawn/);
  });

  it("explains that legacy .doc needs conversion to .docx", async () => {
    const cfb = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(4096)]);
    const res = await upload(base, "/api/word-to-pdf", [{ data: cfb, type: "application/msword", name: "old.doc" }]);
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, "DOC_NOT_SUPPORTED");
  });

  it("rejects a plain ZIP renamed to .docx", async () => {
    const zip = require("../utils/zip").buildZip([{ name: "x.txt", data: Buffer.from("x") }]);
    const res = await upload(base, "/api/word-to-pdf", [{ data: zip, type: "application/zip", name: "z.docx" }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "INVALID_FILE_TYPE");
  });
});

describe("Upload limits and safety", () => {
  it("rejects a file over the per-file limit with 413", async () => {
    const big = Buffer.concat([await fixtures.textPdf(1), Buffer.alloc(6 * 1024 * 1024)]);
    const res = await upload(base, "/compress-pdf-file", [{ data: big, type: MIME.pdf, name: "big.pdf" }]);
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, "LIMIT_FILE_SIZE");
  });

  it("rejects too much data in one task with 413", async () => {
    const part = Buffer.concat([await fixtures.textPdf(1), Buffer.alloc(4.5 * 1024 * 1024)]);
    const res = await upload(base, "/merge", [1, 2, 3].map(i => ({ data: part, type: MIME.pdf, name: `${i}.pdf` })), {}, { field: "files" });
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, "TOTAL_TOO_LARGE");
  });

  it("rejects disallowed extensions", async () => {
    const res = await upload(base, "/compress-pdf-file", [{ data: Buffer.from("MZ"), type: "application/x-msdownload", name: "evil.exe" }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "INVALID_EXTENSION");
  });

  it("does not serve the uploads directory", async () => {
    const res = await fetch(`${base}/uploads/anything.pdf`, { headers: { Accept: "application/json" } });
    assert.equal(res.status, 404);
  });

  it("refuses cross-site POSTs from foreign origins", async () => {
    const res = await upload(base, "/compress-pdf-file", [{ data: await fixtures.textPdf(1), type: MIME.pdf, name: "a.pdf" }], {}, { headers: { Origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "ORIGIN_NOT_ALLOWED");
  });

  it("keeps UTF-8 file names in the download name", async () => {
    const res = await upload(base, "/compress-pdf-file", [{ data: await fixtures.textPdf(1), type: MIME.pdf, name: "रिपोर्ट.pdf" }]);
    assert.equal(res.status, 200);
    assert.equal(res.filename, "रिपोर्ट-compressed.pdf");
  });
});

describe("Concurrency and interruption", () => {
  it("handles simultaneous requests and keeps the server responsive", async () => {
    const input = await fixtures.imagePdf();
    const jobs = Array.from({ length: 6 }, () => upload(base, "/compress-pdf-file", [{ data: input, type: MIME.pdf, name: "a.pdf" }]));
    const started = Date.now();
    const health = await fetch(`${base}/health`);
    const healthMs = Date.now() - started;
    const results = await Promise.all(jobs);
    assert.equal(health.status, 200);
    assert.ok(healthMs < 1000, `health check took ${healthMs} ms while jobs ran`);
    assert.deepEqual(results.map(res => res.status), Array(6).fill(200));
  });

  it("cleans up when the client disconnects mid-job", async () => {
    const controller = new AbortController();
    const pending = upload(base, "/compress-pdf-file", [{ data: await fixtures.imagePdf(), type: MIME.pdf, name: "a.pdf" }], {}, { signal: controller.signal })
      .catch(err => err);
    setTimeout(() => controller.abort(), 150);
    const outcome = await pending;
    assert.equal(outcome.name, "AbortError");
    await new Promise(resolve => setTimeout(resolve, 600));
    const pool = require("../services/jobPool").getPool();
    assert.equal(pool.activeCount, 0, "aborted job must not keep running");
  });
});
