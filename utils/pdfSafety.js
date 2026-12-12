// Decompression-bomb protection for PDFs.
//
// A PDF stream can be compressed ~1000:1, so a small upload can claim gigabytes
// once decoded. Two libraries decode streams for us, and each gets a guard:
//
//  * pdf-lib decodes object streams and xref streams while *loading* a file.
//    Every pdf-lib decoder grows its output through DecodeStream#ensureBuffer,
//    so a cap installed there bounds each stream and the whole document.
//  * pdf.js (PDF → Word) decodes page content, fonts and cmaps lazily inside its
//    bundled worker code, which cannot be patched. assertPdfStreamsBounded() pre-
//    scans the raw file, measuring every non-image stream's decoded size with
//    streaming decoders that keep no output, before pdf.js sees the file.
//
// Image streams are capped where they are decoded (compress) or never decoded at
// all (pdf.js gets maxImageSize: 0). The job pool's memory watchdog is the last
// line of defence for anything that slips past these checks.
const zlib = require("zlib");

const { HttpError } = require("./httpError");

const MB = 1024 * 1024;

const LIMITS = {
  pdfLibStreamBytes: 64 * MB,   // one stream decoded by pdf-lib
  pdfLibTotalBytes: 256 * MB,   // everything pdf-lib decodes for one document
  scanStreamBytes: 48 * MB,     // one non-image stream pdf.js would decode
  scanTotalBytes: 512 * MB,     // all of them together
  scanMaxStreams: 100_000
};

function tooComplex() {
  return new HttpError(
    422,
    "This PDF expands to far more data than its file size suggests, so it was not processed. It may be damaged or deliberately malformed.",
    "PDF_TOO_COMPLEX"
  );
}

/* ------------------------------------------------------------- pdf-lib guard */

let budget = null; // set while a guarded load runs (one job at a time per worker)

function installPdfLibGuard() {
  const DecodeStream = require("pdf-lib/cjs/core/streams/DecodeStream").default;
  if (DecodeStream.prototype.qcGuarded) return;
  const ensureBuffer = DecodeStream.prototype.ensureBuffer;
  DecodeStream.prototype.ensureBuffer = function guardedEnsureBuffer(requested) {
    const current = this.buffer ? this.buffer.byteLength : 0;
    if (requested > current) {
      const overStream = requested > LIMITS.pdfLibStreamBytes;
      if (budget) budget.used += requested - current;
      if (overStream || (budget && budget.used > LIMITS.pdfLibTotalBytes)) {
        // pdf-lib may swallow this while recovering from "invalid objects", so
        // the flag is checked again after loading finishes.
        if (budget) budget.tripped = true;
        throw tooComplex();
      }
    }
    return ensureBuffer.call(this, requested);
  };
  DecodeStream.prototype.qcGuarded = true;
}

async function withPdfLibGuard(fn) {
  installPdfLibGuard();
  const previous = budget;
  const mine = { used: 0, tripped: false };
  budget = mine;
  try {
    const result = await fn();
    if (mine.tripped) throw tooComplex();
    return result;
  } catch (err) {
    if (mine.tripped) throw tooComplex();
    throw err;
  } finally {
    budget = previous;
  }
}

/* ------------------------------------------------------- raw stream scanner */

const FILTER_ALIASES = {
  FlateDecode: "flate", Fl: "flate",
  LZWDecode: "lzw", LZW: "lzw",
  RunLengthDecode: "rl", RL: "rl",
  ASCII85Decode: "a85", A85: "a85",
  ASCIIHexDecode: "ahx", AHx: "ahx"
};

function parseFilters(dict) {
  const match = dict.match(/\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/);
  if (!match) return [];
  const names = match[1].match(/\/[A-Za-z0-9]+/g) || [];
  const chain = [];
  for (const name of names) {
    const kind = FILTER_ALIASES[name.slice(1)];
    if (!kind) break; // DCT, JPX, CCITT, JBIG2, Crypt…: not expanded by us
    chain.push(kind);
  }
  return chain;
}

function looksLikeZlib(data) {
  if (data.length < 2) return false;
  const cmf = data[0];
  const flg = data[1];
  return (cmf & 0x0f) === 8 && (cmf >> 4) <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

// Streams the input through inflate, counting output and keeping it only when
// `collect` is set. Stops as soon as `cap` is exceeded. A corrupt tail still
// reports everything decoded before it (pdf.js would have allocated that too).
function inflateBounded(input, cap, collect) {
  return new Promise(resolve => {
    const inflate = zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const chunks = [];
    let count = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inflate.destroy();
      resolve({ count, bytes: collect ? Buffer.concat(chunks) : null });
    };
    inflate.on("data", data => {
      count += data.length;
      if (count > cap) return finish();
      if (collect) chunks.push(data);
    });
    inflate.on("end", finish);
    inflate.on("error", finish);
    inflate.end(input);
  });
}

// LZW (PDF variant, EarlyChange=1). Tracks string lengths only, so counting the
// output needs no memory beyond the 4096-entry table.
function lzwBounded(input, cap, collect) {
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const length = new Int32Array(4096);
  for (let i = 0; i < 256; i += 1) { prefix[i] = -1; suffix[i] = i; length[i] = 1; }
  let next = 258;
  let codeLength = 9;
  let previous = -1;
  let bitBuffer = 0;
  let bits = 0;
  let count = 0;
  const out = collect ? [] : null;
  const emit = code => {
    if (!collect) return;
    const bytes = new Uint8Array(length[code]);
    for (let c = code, i = length[code] - 1; i >= 0; c = prefix[c], i -= 1) bytes[i] = suffix[c];
    out.push(bytes);
  };
  for (let i = 0; i < input.length; i += 1) {
    bitBuffer = (bitBuffer << 8) | input[i];
    bits += 8;
    while (bits >= codeLength) {
      const code = (bitBuffer >>> (bits - codeLength)) & ((1 << codeLength) - 1);
      bits -= codeLength;
      if (code === 256) { next = 258; codeLength = 9; previous = -1; continue; }
      if (code === 257) return { count, bytes: collect ? Buffer.concat(out) : null };
      let first;
      if (code < next) {
        let c = code;
        while (prefix[c] !== -1) c = prefix[c];
        first = suffix[c];
        if (previous !== -1 && next < 4096) {
          prefix[next] = previous; suffix[next] = first; length[next] = length[previous] + 1; next += 1;
        }
        count += length[code];
        if (count > cap) return { count, bytes: null };
        emit(code);
      } else if (code === next && previous !== -1) {
        let c = previous;
        while (prefix[c] !== -1) c = prefix[c];
        first = suffix[c];
        if (next < 4096) {
          prefix[next] = previous; suffix[next] = first; length[next] = length[previous] + 1; next += 1;
        }
        count += length[code];
        if (count > cap) return { count, bytes: null };
        emit(code);
      } else {
        return { count, bytes: collect ? Buffer.concat(out) : null }; // corrupt
      }
      previous = code;
      if (next + 1 >= (1 << codeLength) && codeLength < 12) codeLength += 1;
    }
    bitBuffer &= 0xffff;
  }
  return { count, bytes: collect ? Buffer.concat(out) : null };
}

function runLengthBounded(input, cap, collect) {
  const out = collect ? [] : null;
  let count = 0;
  for (let i = 0; i < input.length;) {
    const n = input[i];
    if (n === 128) break;
    if (n < 128) {
      const run = input.subarray(i + 1, i + 2 + n);
      count += run.length;
      if (collect) out.push(run);
      i += n + 2;
    } else {
      const times = 257 - n;
      count += times;
      if (collect && i + 1 < input.length) out.push(Buffer.alloc(times, input[i + 1]));
      i += 2;
    }
    if (count > cap) return { count, bytes: null };
  }
  return { count, bytes: collect ? Buffer.concat(out) : null };
}

function asciiHexDecode(input) {
  const text = input.toString("latin1");
  const end = text.indexOf(">");
  const hex = (end >= 0 ? text.slice(0, end) : text).replace(/[^0-9a-fA-F]/g, "");
  return Buffer.from(hex.length % 2 ? hex + "0" : hex, "hex");
}

function ascii85Decode(input) {
  const text = input.toString("latin1");
  const end = text.indexOf("~>");
  const body = (end >= 0 ? text.slice(0, end) : text).replace(/\s+/g, "");
  const out = [];
  let group = [];
  for (const ch of body) {
    if (ch === "z" && !group.length) { out.push(0, 0, 0, 0); continue; }
    const v = ch.charCodeAt(0) - 33;
    if (v < 0 || v > 84) continue;
    group.push(v);
    if (group.length === 5) {
      let n = 0;
      for (const d of group) n = n * 85 + d;
      out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
      group = [];
    }
  }
  if (group.length > 1) {
    const size = group.length - 1;
    while (group.length < 5) group.push(84);
    let n = 0;
    for (const d of group) n = n * 85 + d;
    out.push(...[(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].slice(0, size));
  }
  return Buffer.from(out);
}

// Decoded size of one stream whose data starts at `input[0]`. Each decoder stops
// at its own end marker, so the rest of the file can be passed as input.
async function decodedSize(chain, input, cap) {
  let data = input;
  for (let i = 0; i < chain.length; i += 1) {
    const last = i === chain.length - 1;
    const kind = chain[i];
    let result;
    if (kind === "flate") result = await inflateBounded(data, cap, !last);
    else if (kind === "lzw") result = lzwBounded(data, cap, !last);
    else if (kind === "rl") result = runLengthBounded(data, cap, !last);
    else {
      const bytes = kind === "ahx" ? asciiHexDecode(data) : ascii85Decode(data);
      result = { count: bytes.length, bytes };
    }
    if (last || result.count > cap) return result.count;
    data = result.bytes;
  }
  return 0;
}

// Measures every non-image stream in the raw file and throws PDF_TOO_COMPLEX when
// one, or all of them together, decode to more than the limits allow.
async function assertPdfStreamsBounded(buffer, limits = {}) {
  const streamCap = limits.streamBytes ?? LIMITS.scanStreamBytes;
  const totalCap = limits.totalBytes ?? LIMITS.scanTotalBytes;
  const text = buffer.toString("latin1");
  const keyword = /stream(?:\r\n|\n|\r)/g;
  let total = 0;
  let streams = 0;
  let match;

  while ((match = keyword.exec(text))) {
    const at = match.index;
    if (text.startsWith("end", at - 3)) continue;
    streams += 1;
    if (streams > LIMITS.scanMaxStreams) throw tooComplex();

    // The stream dictionary sits between the "N G obj" header and "stream".
    const windowStart = Math.max(0, at - 8192);
    const before = text.slice(windowStart, at);
    let dictStart = 0;
    for (const header of before.matchAll(/\d+\s+\d+\s+obj\b/g)) dictStart = header.index;
    const dict = before.slice(dictStart);

    const dataStart = at + match[0].length;
    const data = buffer.subarray(dataStart);
    // Images are never decoded by pdf.js here (maxImageSize: 0).
    if (/\/Subtype\s*\/Image\b/.test(dict) && !/\/Type\s*\/(?:ObjStm|XRef)\b/.test(dict)) continue;

    let chain = parseFilters(dict);
    if (!chain.length && looksLikeZlib(data)) chain = ["flate"]; // dictionary we could not read
    if (!chain.length) continue;

    const size = await decodedSize(chain, data, streamCap);
    if (size > streamCap) throw tooComplex();
    total += size;
    if (total > totalCap) throw tooComplex();
    keyword.lastIndex = dataStart;
  }
  return { streams, decodedBytes: total };
}

module.exports = {
  LIMITS,
  installPdfLibGuard,
  withPdfLibGuard,
  assertPdfStreamsBounded,
  tooComplex,
  // exported for unit tests
  lzwBounded,
  runLengthBounded,
  inflateBounded
};
