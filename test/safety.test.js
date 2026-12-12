// Unit tests for the decompression-bomb pre-checks (utils/pdfSafety.js,
// utils/zipSafety.js). Small inputs with tiny limits, so nothing large is ever
// decoded in the test runner.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");

require("./helpers");
const { lzwBounded, runLengthBounded, inflateBounded, assertPdfStreamsBounded, withPdfLibGuard } = require("../utils/pdfSafety");
const { assertDocxBounded } = require("../utils/zipSafety");
const { PDFDocument, PDFName } = require("pdf-lib");

// PDF LZW encoder (EarlyChange = 1), used only to build test inputs.
function lzwEncode(input) {
  const out = [];
  let acc = 0;
  let bits = 0;
  let width = 9;
  const put = code => {
    acc = (acc << width) | code;
    bits += width;
    while (bits >= 8) { out.push((acc >>> (bits - 8)) & 255); bits -= 8; }
    acc &= (1 << bits) - 1;
  };
  const dict = new Map();
  let next = 258;
  put(256);
  let w = String.fromCharCode(input[0]);
  for (let i = 1; i < input.length; i += 1) {
    const c = String.fromCharCode(input[i]);
    if (dict.has(w + c)) { w += c; continue; }
    put(w.length === 1 ? w.charCodeAt(0) : dict.get(w));
    if (next < 4096) {
      dict.set(w + c, next);
      next += 1;
      if (next >= (1 << width) && width < 12) width += 1;
    }
    w = c;
  }
  put(w.length === 1 ? w.charCodeAt(0) : dict.get(w));
  put(257);
  if (bits) out.push((acc << (8 - bits)) & 255);
  return Buffer.from(out);
}

describe("bounded LZW decoder", () => {
  it("decodes the PDF specification's example (ISO 32000-1 §7.4.4.2)", () => {
    const encoded = Buffer.from([0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01]);
    const r = lzwBounded(encoded, 1e6, true);
    assert.deepEqual([...r.bytes], [0x2d, 0x2d, 0x2d, 0x2d, 0x2d, 0x41, 0x2d, 0x2d, 0x2d, 0x42]);
  });

  it("round-trips text and long runs (code width changes, full table)", () => {
    const text = Buffer.from("QuickConvert LZW test — ".repeat(3000), "utf8");
    const zeros = Buffer.alloc(300_000);
    for (const input of [text, zeros]) {
      const r = lzwBounded(lzwEncode(input), 1e9, true);
      assert.equal(r.count, input.length);
      assert.ok(r.bytes.equals(input));
    }
  });

  it("stops counting as soon as the cap is passed", () => {
    const r = lzwBounded(lzwEncode(Buffer.alloc(2_000_000)), 100_000, false);
    assert.ok(r.count > 100_000 && r.count < 200_000, String(r.count));
  });
});

describe("bounded RunLength and Flate decoders", () => {
  it("RunLength: literal runs, repeats and the end marker", () => {
    const input = Buffer.from([2, 65, 66, 67, 254, 88, 128, 1, 1]); // "ABC" + "XXX", then EOD
    const r = runLengthBounded(input, 1e6, true);
    assert.equal(r.bytes.toString(), "ABCXXX");
  });

  it("RunLength: repeated 128-byte runs hit the cap", () => {
    const input = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i % 2 ? 0 : 129)));
    assert.ok(runLengthBounded(input, 10_000, false).count > 10_000);
  });

  it("Flate: stops at the cap, and reports data decoded before a corrupt tail", async () => {
    const bomb = zlib.deflateSync(Buffer.alloc(50_000_000));
    const capped = await inflateBounded(bomb, 1_000_000, false);
    assert.ok(capped.count > 1_000_000 && capped.count < 50_000_000);

    const good = zlib.deflateSync(Buffer.alloc(200_000, 7));
    const corrupt = Buffer.concat([good.subarray(0, good.length - 8), Buffer.from("garbage!")]);
    const partial = await inflateBounded(corrupt, 1e9, false);
    assert.ok(partial.count > 100_000, `counted ${partial.count}`);
  });
});

async function pdfWithStream(data, dict) {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  const stream = doc.context.stream(data, dict);
  page.node.set(PDFName.of("Contents"), doc.context.register(stream));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

describe("assertPdfStreamsBounded", () => {
  const small = { streamBytes: 1_000_000, totalBytes: 3_000_000 };

  it("accepts an ordinary PDF", async () => {
    const doc = await PDFDocument.create();
    doc.addPage().drawText("hello");
    const r = await assertPdfStreamsBounded(Buffer.from(await doc.save()), small);
    assert.ok(r.streams >= 1);
  });

  for (const [label, filter, encode] of [
    ["Flate", "FlateDecode", data => zlib.deflateSync(data)],
    ["LZW", "LZWDecode", lzwEncode],
    ["ASCIIHex → Flate", ["ASCIIHexDecode", "FlateDecode"], data => Buffer.from(zlib.deflateSync(data).toString("hex") + ">")]
  ]) {
    it(`rejects an oversized ${label} content stream with 422 PDF_TOO_COMPLEX`, async () => {
      const pdf = await pdfWithStream(encode(Buffer.alloc(5_000_000, 32)), { Filter: filter });
      await assert.rejects(assertPdfStreamsBounded(pdf, small), err => err.status === 422 && err.code === "PDF_TOO_COMPLEX");
    });
  }

  it("rejects many streams that are each small but large in total", async () => {
    const doc = await PDFDocument.create();
    const data = zlib.deflateSync(Buffer.alloc(900_000, 32));
    for (let i = 0; i < 5; i += 1) {
      const page = doc.addPage();
      page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(data, { Filter: "FlateDecode" })));
    }
    const pdf = Buffer.from(await doc.save({ useObjectStreams: false }));
    await assert.rejects(assertPdfStreamsBounded(pdf, small), err => err.code === "PDF_TOO_COMPLEX");
  });

  it("skips image streams (they are never decoded by the text extractor)", async () => {
    const pdf = await pdfWithStream(zlib.deflateSync(Buffer.alloc(5_000_000)), {
      Type: "XObject", Subtype: "Image", Width: 2000, Height: 2500, ColorSpace: "DeviceGray", BitsPerComponent: 8, Filter: "FlateDecode"
    });
    await assertPdfStreamsBounded(pdf, small);
  });

  it("detects zlib data even when the stream dictionary cannot be read", async () => {
    const pdf = await pdfWithStream(zlib.deflateSync(Buffer.alloc(5_000_000, 32)), {});
    await assert.rejects(assertPdfStreamsBounded(pdf, small), err => err.code === "PDF_TOO_COMPLEX");
  });
});

describe("pdf-lib load guard", () => {
  it("passes normal loads through", async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const bytes = await doc.save();
    const loaded = await withPdfLibGuard(() => PDFDocument.load(bytes));
    assert.equal(loaded.getPageCount(), 1);
  });
});

// Minimal ZIP writer for DOCX test cases.
function zip(entries, { flags = 0 } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, method = 8 } of entries) {
    const body = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(100, 24); // lies about size
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe("assertDocxBounded", () => {
  const limits = { entries: 50, xmlEntryBytes: 1_000_000, otherEntryBytes: 2_000_000, totalBytes: 3_000_000 };
  const doc = Buffer.from("<w:document/>");

  it("accepts a small document", async () => {
    const r = await assertDocxBounded(zip([{ name: "word/document.xml", data: doc }, { name: "word/media/a.png", data: Buffer.alloc(10), method: 0 }]), limits);
    assert.equal(r.entries, 2);
  });

  it("measures real inflated sizes, ignoring the sizes the headers declare", async () => {
    const bomb = zip([{ name: "word/document.xml", data: Buffer.alloc(5_000_000, 60) }]);
    assert.ok(bomb.length < 10_000);
    await assert.rejects(assertDocxBounded(bomb, limits), err => err.status === 422 && err.code === "DOCX_TOO_COMPLEX");
  });

  it("limits the total across parts and the number of entries", async () => {
    const parts = Array.from({ length: 4 }, (_, i) => ({ name: `word/media/${i}.bin`, data: Buffer.alloc(900_000) }));
    await assert.rejects(assertDocxBounded(zip(parts), limits), err => err.code === "DOCX_TOO_COMPLEX");
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `p${i}.xml`, data: doc }));
    await assert.rejects(assertDocxBounded(zip(many), limits), err => err.code === "DOCX_TOO_COMPLEX");
  });

  it("reports password-protected and damaged files clearly", async () => {
    await assert.rejects(assertDocxBounded(zip([{ name: "word/document.xml", data: doc }], { flags: 1 }), limits), err => err.status === 400 && err.code === "DOCX_ENCRYPTED");
    await assert.rejects(assertDocxBounded(Buffer.from("PK not really a zip"), limits), err => err.code === "INVALID_DOCX");
    const unknownMethod = zip([{ name: "word/document.xml", data: doc, method: 12 }]);
    await assert.rejects(assertDocxBounded(unknownMethod, limits), err => err.code === "INVALID_DOCX");
  });
});
