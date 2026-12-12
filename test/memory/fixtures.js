// Hostile and benign inputs for the isolated memory tests. Every builder streams
// its big payloads (zeros/spaces) through zlib so building a fixture never needs
// the decompressed bytes in memory.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const sharp = require("sharp");
const { PDFDocument, PDFName, StandardFonts } = require("pdf-lib");
const ops = require("pdf-lib");

const MB = 1024 * 1024;

// Deflates `total` bytes of `fill` without ever holding them all in memory.
function deflateFill(total, fill = 0) {
  const chunk = Buffer.alloc(Math.min(total, 16 * MB), fill);
  const deflate = zlib.createDeflate({ level: 9 });
  const out = [];
  deflate.on("data", data => out.push(data));
  return new Promise((resolve, reject) => {
    deflate.on("end", () => resolve(Buffer.concat(out)));
    deflate.on("error", reject);
    let left = total;
    const pump = () => {
      while (left > 0) {
        const size = Math.min(left, chunk.length);
        left -= size;
        if (!deflate.write(size === chunk.length ? chunk : chunk.subarray(0, size))) {
          deflate.once("drain", pump);
          return;
        }
      }
      deflate.end();
    };
    pump();
  });
}

function drawImageOnPage(page, name, width, height) {
  page.pushOperators(
    ops.pushGraphicsState(),
    ops.concatTransformationMatrix(width, 0, 0, height, 0, 0),
    ops.drawObject(name),
    ops.popGraphicsState()
  );
}

/* --------------------------------------------------------------- PDF bombs */

// R-01 as reported: the image claims to be 100×100 but inflates to `inflatedMb`.
async function pdfLyingImageBomb(inflatedMb = 400) {
  const doc = await PDFDocument.create();
  const stream = doc.context.stream(await deflateFill(inflatedMb * MB), {
    Type: "XObject", Subtype: "Image", Width: 100, Height: 100,
    ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode"
  });
  const page = doc.addPage([200, 200]);
  page.node.setXObject(PDFName.of("Im1"), doc.context.register(stream));
  drawImageOnPage(page, "Im1", 200, 200);
  return Buffer.from(await doc.save());
}

// Honest but enormous dimensions: 20000×20000 RGB = 1.2 GB decoded from ~1 MB.
async function pdfHugeDimensionImage(side = 20000) {
  const doc = await PDFDocument.create();
  const stream = doc.context.stream(await deflateFill(side * side * 3), {
    Type: "XObject", Subtype: "Image", Width: side, Height: side,
    ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode"
  });
  const page = doc.addPage([400, 400]);
  page.node.setXObject(PDFName.of("Im1"), doc.context.register(stream));
  drawImageOnPage(page, "Im1", 400, 400);
  return Buffer.from(await doc.save());
}

// Many medium images (each legitimately sized) to exercise per-document budgets.
async function pdfManyImages(count = 60, side = 3000) {
  const doc = await PDFDocument.create();
  const deflated = await deflateFill(side * side * 3, 0x80);
  for (let i = 0; i < count; i += 1) {
    const stream = doc.context.stream(deflated, {
      Type: "XObject", Subtype: "Image", Width: side, Height: side,
      ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode"
    });
    const page = doc.addPage([300, 300]);
    page.node.setXObject(PDFName.of("Im1"), doc.context.register(stream));
    drawImageOnPage(page, "Im1", 300, 300);
  }
  return Buffer.from(await doc.save());
}

// A compressed object stream (/Type /ObjStm) that inflates to `inflatedMb`.
// pdf-lib decodes object streams while parsing, so this hits every PDF tool.
async function pdfObjectStreamBomb(inflatedMb = 400) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]).drawText("x", { x: 10, y: 10, size: 10, font: await doc.embedFont(StandardFonts.Helvetica) });
  const header = "900 0 ";
  const body = "null";
  const head = Buffer.from(header + body, "latin1");
  // Decoded bytes = header + body + padding of spaces.
  const deflate = zlib.createDeflate({ level: 9 });
  const out = [];
  deflate.on("data", data => out.push(data));
  const done = new Promise(resolve => deflate.on("end", resolve));
  deflate.write(head);
  const spaces = Buffer.alloc(16 * MB, 0x20);
  for (let left = inflatedMb * MB; left > 0; left -= spaces.length) {
    if (!deflate.write(left >= spaces.length ? spaces : spaces.subarray(0, left))) {
      await new Promise(resolve => deflate.once("drain", resolve));
    }
  }
  deflate.end();
  await done;
  const stream = doc.context.stream(Buffer.concat(out), { Type: "ObjStm", N: 1, First: header.length, Filter: "FlateDecode" });
  doc.context.register(stream);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// A page content stream that inflates to `inflatedMb` of whitespace.
async function pdfContentStreamBomb(inflatedMb = 400) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  page.drawText("Hello bomb", { x: 20, y: 250, size: 14, font: await doc.embedFont(StandardFonts.Helvetica) });
  const stream = doc.context.stream(await deflateFill(inflatedMb * MB, 0x20), { Filter: "FlateDecode" });
  const contents = page.node.Contents();
  const ref = doc.context.register(stream);
  page.node.set(PDFName.of("Contents"), doc.context.obj([...(contents ? (contents.asArray ? contents.asArray() : [page.node.get(PDFName.of("Contents"))]) : []), ref]));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/* ---------------------------------------------------------- normal inputs */

async function noisyJpeg(width, height, quality = 92) {
  return sharp({ create: { width, height, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } } })
    .jpeg({ quality }).toBuffer();
}

// ~2 MB, three pages of photos: the R-02 input.
async function pdfThreePhotos() {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i += 1) {
    const jpg = await doc.embedJpg(await noisyJpeg(1100, 800));
    doc.addPage([550, 400]).drawImage(jpg, { x: 0, y: 0, width: 550, height: 400 });
  }
  return Buffer.from(await doc.save());
}

// R-05 input: three pages sharing one 8000×8000 JPEG, plus a line of text.
async function pdfSharedHugeJpeg(side = 8000) {
  const doc = await PDFDocument.create();
  const jpgBytes = await sharp({ create: { width: side, height: side, channels: 3, background: "#5577aa" } }).jpeg({ quality: 70 }).toBuffer();
  const jpg = await doc.embedJpg(jpgBytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 3; i += 1) {
    const page = doc.addPage([595, 842]);
    page.drawImage(jpg, { x: 0, y: 200, width: 595, height: 595 });
    page.drawText(`Caption for page ${i + 1}`, { x: 56, y: 100, size: 12, font });
  }
  return Buffer.from(await doc.save());
}

async function textPdf(pages = 5) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i += 1) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Heading ${i}`, { x: 56, y: 770, size: 22, font });
    for (let line = 0; line < 30; line += 1) page.drawText(`Body line ${line + 1} of page ${i}.`, { x: 56, y: 720 - line * 18, size: 11, font });
  }
  return Buffer.from(await doc.save());
}

// A real-world-like scan: 4 pages of large Flate RGB images (what many scanners emit).
async function pdfScannedPages() {
  const doc = await PDFDocument.create();
  // A 300 dpi A4 "scan": rows of dark text-like strokes on off-white paper.
  const lines = Array.from({ length: 70 }, (_, i) =>
    `<rect x="${180 + (i * 37) % 120}" y="${200 + i * 44}" width="${1700 + (i * 53) % 400}" height="18" fill="#222" opacity="0.85"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2480" height="3508"><rect width="100%" height="100%" fill="#f4f1ea"/>${lines}</svg>`;
  const raw = await sharp(Buffer.from(svg)).flatten({ background: "#f4f1ea" }).removeAlpha().raw().toBuffer();
  const deflated = zlib.deflateSync(raw, { level: 6 });
  for (let i = 0; i < 4; i += 1) {
    const stream = doc.context.stream(deflated, {
      Type: "XObject", Subtype: "Image", Width: 2480, Height: 3508,
      ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode"
    });
    const page = doc.addPage([595, 842]);
    page.node.setXObject(PDFName.of("Im1"), doc.context.register(stream));
    drawImageOnPage(page, "Im1", 595, 842);
  }
  return Buffer.from(await doc.save());
}

// Many pages that all reference ONE large, incompressible image. Every split part
// must carry its own copy, so output ≈ pages × image even though the input is small.
async function pdfSharedLargeImage(pages = 70, side = 1200) {
  const doc = await PDFDocument.create();
  const raw = require("crypto").randomBytes(side * side * 3);
  const ref = doc.context.register(doc.context.stream(raw, {
    Type: "XObject", Subtype: "Image", Width: side, Height: side, ColorSpace: "DeviceRGB", BitsPerComponent: 8
  }));
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage([595, 595]);
    page.node.setXObject(PDFName.of("Im1"), ref);
    drawImageOnPage(page, "Im1", 595, 595);
  }
  return Buffer.from(await doc.save());
}

/* -------------------------------------------------------------- DOCX bombs */

async function docxWithImages(images) {
  const docx = require("docx");
  const children = [
    new docx.Paragraph({ heading: docx.HeadingLevel.HEADING_1, children: [new docx.TextRun("Image test")] }),
    new docx.Paragraph("नमस्ते दुनिया — हिंदी पाठ का परीक्षण।")
  ];
  for (const image of images) {
    children.push(new docx.Paragraph({ children: [new docx.ImageRun({ type: image.type, data: image.data, transformation: { width: 300, height: 300 } })] }));
  }
  return Buffer.from(await docx.Packer.toBuffer(new docx.Document({ sections: [{ children }] })));
}

// R-03 as reported: one 10000×10000 PNG (a few hundred KB) inside a tiny DOCX.
async function docxPngBomb(side = 10000) {
  const png = await sharp({ create: { width: side, height: side, channels: 3, background: "#dd2222" } }).png({ compressionLevel: 9 }).toBuffer();
  return docxWithImages([{ type: "png", data: png }]);
}

// One honest 3000×3000 PNG referenced 80 times (each reference is a separate run).
async function docxRepeatedImage(count = 80, side = 3000) {
  const png = await sharp({ create: { width: side, height: side, channels: 3, background: "#2266dd" } }).png({ compressionLevel: 9 }).toBuffer();
  return docxWithImages(Array.from({ length: count }, () => ({ type: "png", data: png })));
}

// A huge JPEG (sharp-created, honest header) inside a DOCX.
async function docxJpegBomb(side = 12000) {
  const jpg = await sharp({ create: { width: side, height: side, channels: 3, background: "#22aa44" } }).jpeg({ quality: 50 }).toBuffer();
  return docxWithImages([{ type: "jpg", data: jpg }]);
}

// Writes a ZIP by hand so one entry can be a streamed deflate bomb.
async function zipWithBomb(baseDocx, entryName, prefix, padBytes, suffix) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(baseDocx);
  const entries = [];
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name].dir || name === entryName) continue;
    entries.push({ name, data: await zip.files[name].async("nodebuffer") });
  }

  // Bomb entry: deflate-raw of prefix + padding + suffix, CRC computed incrementally.
  const deflate = zlib.createDeflateRaw({ level: 9 });
  const out = [];
  deflate.on("data", data => out.push(data));
  const done = new Promise(resolve => deflate.on("end", resolve));
  let crc = 0;
  const feed = async buf => {
    crc = zlib.crc32(buf, crc);
    if (!deflate.write(buf)) await new Promise(resolve => deflate.once("drain", resolve));
  };
  await feed(Buffer.from(prefix, "utf8"));
  const pad = Buffer.alloc(16 * MB, 0x20);
  for (let left = padBytes; left > 0; left -= pad.length) await feed(left >= pad.length ? pad : pad.subarray(0, left));
  await feed(Buffer.from(suffix, "utf8"));
  deflate.end();
  await done;
  const compressed = Buffer.concat(out);
  const uncompressedSize = Buffer.byteLength(prefix) + padBytes + Buffer.byteLength(suffix);

  const parts = [];
  const central = [];
  let offset = 0;
  const add = (name, data, { method, crc32, size }) => {
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(crc32 >>> 0, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(size >>> 0, 22); local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(method, 10); c.writeUInt32LE(crc32 >>> 0, 16); c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(size >>> 0, 24); c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  };
  add(entryName, compressed, { method: 8, crc32: crc, size: uncompressedSize });
  for (const entry of entries) add(entry.name, entry.data, { method: 0, crc32: zlib.crc32(entry.data), size: entry.data.length });
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length + 1, 8); end.writeUInt16LE(entries.length + 1, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

// word/document.xml inflates to ~`padMb` MB (whitespace between elements: valid XML).
async function docxXmlBomb(padMb = 600) {
  const base = await docxWithImages([]);
  const JSZip = require("jszip");
  const xml = await (await JSZip.loadAsync(base)).file("word/document.xml").async("string");
  const cut = xml.indexOf("<w:body>") + "<w:body>".length;
  return zipWithBomb(base, "word/document.xml", xml.slice(0, cut), padMb * MB, xml.slice(cut));
}

// Normal Word document: Hindi, table, list and a photo (must keep working).
async function docxNormal() {
  const docx = require("docx");
  const photo = await sharp({ create: { width: 1600, height: 1200, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg({ quality: 85 }).toBuffer();
  const logo = await sharp({ create: { width: 400, height: 200, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
  const children = [
    new docx.Paragraph({ heading: docx.HeadingLevel.HEADING_1, children: [new docx.TextRun("Quarterly Report")] }),
    new docx.Paragraph("नमस्ते दुनिया — हिंदी पाठ का परीक्षण।"),
    new docx.Paragraph({ text: "First bullet", bullet: { level: 0 } }),
    new docx.Table({ rows: [
      new docx.TableRow({ children: [new docx.TableCell({ children: [new docx.Paragraph("Region")] }), new docx.TableCell({ children: [new docx.Paragraph("Revenue")] })] }),
      new docx.TableRow({ children: [new docx.TableCell({ children: [new docx.Paragraph("North")] }), new docx.TableCell({ children: [new docx.Paragraph("₹ 1,20,000")] })] })
    ] }),
    new docx.Paragraph({ children: [new docx.ImageRun({ type: "jpg", data: photo, transformation: { width: 480, height: 360 } })] }),
    new docx.Paragraph({ children: [new docx.ImageRun({ type: "png", data: logo, transformation: { width: 200, height: 100 } })] })
  ];
  for (let i = 0; i < 80; i += 1) children.push(new docx.Paragraph(`Filler paragraph ${i + 1} with some ordinary text to fill pages.`));
  return Buffer.from(await docx.Packer.toBuffer(new docx.Document({ sections: [{ children }] })));
}

function write(dir, name, data) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

module.exports = {
  MB,
  write,
  pdfSharedLargeImage,
  pdfLyingImageBomb,
  pdfHugeDimensionImage,
  pdfManyImages,
  pdfObjectStreamBomb,
  pdfContentStreamBomb,
  pdfThreePhotos,
  pdfSharedHugeJpeg,
  pdfScannedPages,
  textPdf,
  docxPngBomb,
  docxRepeatedImage,
  docxJpegBomb,
  docxXmlBomb,
  docxNormal
};
