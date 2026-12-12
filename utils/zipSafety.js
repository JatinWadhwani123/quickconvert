// Pre-flight check for ZIP containers (DOCX). Word files are ZIP archives, and
// mammoth/JSZip inflate parts fully into memory, so a 600 KB .docx whose
// word/document.xml inflates to 600 MB would exhaust memory before conversion
// even starts. This reads the central directory and measures every entry's real
// decompressed size with a streaming inflater that keeps no output. Sizes declared
// in the headers are never trusted.
const zlib = require("zlib");

const { HttpError } = require("./httpError");

const MB = 1024 * 1024;

const DOCX_LIMITS = {
  entries: 5000,
  xmlEntryBytes: 32 * MB,   // one XML part (document.xml of a ~3000-page text)
  otherEntryBytes: 64 * MB, // one media file
  totalBytes: 256 * MB
};

function tooComplex(message) {
  return new HttpError(
    422,
    message || "This Word document expands to far more data than its file size suggests, so it was not converted. It may be damaged or deliberately malformed.",
    "DOCX_TOO_COMPLEX"
  );
}

function invalid() {
  return new HttpError(422, "The Word document could not be read. It may be damaged.", "INVALID_DOCX");
}

function inflatedSize(data, cap) {
  return new Promise(resolve => {
    const inflate = zlib.createInflateRaw({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    let count = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inflate.destroy();
      resolve(count);
    };
    inflate.on("data", chunk => {
      count += chunk.length;
      if (count > cap) finish();
    });
    inflate.on("end", finish);
    inflate.on("error", finish);
    inflate.end(data);
  });
}

function readCentralDirectory(buffer) {
  // End of central directory: last 22 bytes + up to 64 KB comment.
  const from = Math.max(0, buffer.length - 22 - 0xffff);
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < from || eocd + 22 > buffer.length) throw invalid();
  const count = buffer.readUInt16LE(eocd + 10);
  const size = buffer.readUInt32LE(eocd + 12);
  const offset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw tooComplex(); // ZIP64: never needed by real .docx
  if (offset + size > buffer.length) throw invalid();

  const entries = [];
  let at = offset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) throw invalid();
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const localOffset = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    entries.push({ name, flags, method, compressedSize, localOffset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function assertDocxBounded(buffer, limits = DOCX_LIMITS) {
  const entries = readCentralDirectory(buffer);
  if (entries.length > limits.entries) throw tooComplex();

  let total = 0;
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    if (entry.flags & 0x1) {
      throw new HttpError(400, "This Word document is password-protected. Remove the password and try again.", "DOCX_ENCRYPTED");
    }
    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw invalid();
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, Math.min(buffer.length, start + entry.compressedSize));
    const cap = /\.(xml|rels)$/i.test(entry.name) ? limits.xmlEntryBytes : limits.otherEntryBytes;

    let size;
    if (entry.method === 0) size = data.length;
    else if (entry.method === 8) size = await inflatedSize(data, cap);
    else throw invalid(); // Word only writes stored or deflated parts

    if (size > cap) throw tooComplex();
    total += size;
    if (total > limits.totalBytes) throw tooComplex();
  }
  return { entries: entries.length, totalBytes: total };
}

module.exports = { DOCX_LIMITS, assertDocxBounded };
