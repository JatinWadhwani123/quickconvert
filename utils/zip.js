const fs = require("fs");
const zlib = require("zlib");

// Minimal ZIP writer. Uses Node's built-in zlib.crc32 (Node >= 22.2).
//  * buildZip: in-memory, stored entries (small outputs).
//  * writeZipFromFiles: entries read one at a time from disk and written straight
//    to the output file, so memory stays at about one entry regardless of the
//    archive size; each entry is deflated only when that saves at least 5%.

function dosDateTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function buildZip(entries) {
  const { time, day } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = zlib.crc32(data) >>> 0;

    if (data.length >= 0xffffffff || offset >= 0xffffffff) {
      throw new Error("ZIP64 is not supported; output too large");
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0x0800, 6);      // UTF-8 names
    local.writeUInt16LE(0, 8);           // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, end]);
}

async function writeZip(filePath, entries) {
  await fs.promises.writeFile(filePath, buildZip(entries));
}

const ZIP32_LIMIT = 0xffffffff;

async function writeZipFromFiles(outPath, entries, { compress = true, maxBytes = ZIP32_LIMIT } = {}) {
  const { time, day } = dosDateTime();
  const handle = await fs.promises.open(outPath, "w");
  const central = [];
  let offset = 0;
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.name, "utf8");
      const raw = await fs.promises.readFile(entry.path);
      const crc = zlib.crc32(raw) >>> 0;
      let data = raw;
      let method = 0;
      if (compress && raw.length > 1024) {
        const deflated = zlib.deflateRawSync(raw, { level: 6 });
        if (deflated.length < raw.length * 0.95) {
          data = deflated;
          method = 8;
        }
      }
      if (raw.length >= ZIP32_LIMIT || offset + 30 + name.length + data.length >= Math.min(maxBytes, ZIP32_LIMIT)) {
        const err = new Error("ZIP output limit exceeded");
        err.code = "ZIP_TOO_LARGE";
        throw err;
      }

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(day, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(name.length, 26);
      await handle.write(Buffer.concat([local, name]));
      await handle.write(data);

      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(method, 10);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(day, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(data.length, 20);
      header.writeUInt32LE(raw.length, 24);
      header.writeUInt16LE(name.length, 28);
      header.writeUInt32LE(offset, 42);
      central.push(header, name);
      offset += 30 + name.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(offset, 16);
    await handle.write(Buffer.concat([centralBuf, end]));
    return offset + centralBuf.length + end.length;
  } finally {
    await handle.close();
  }
}

module.exports = { buildZip, writeZip, writeZipFromFiles };
