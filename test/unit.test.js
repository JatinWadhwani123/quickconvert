const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { fixtures, readZip } = require("./helpers");
const { JobPool } = require("../services/jobPool");
const { parsePageGroups, parsePageSelection } = require("../utils/pdfPages");
const { buildZip } = require("../utils/zip");
const { contentDisposition } = require("../services/fileToolsService");
const { stripQuery } = require("../middleware/security");

// QA-1a: config/env.js loads .env from the working folder whenever NODE_ENV is not
// "test", so every child here runs from a fresh, empty temporary folder with a
// minimal explicit environment and loads config/env.js by absolute path. The probe
// (test/envReadProbe.js) records, and refuses, any attempt to open a .env file in
// the project folder; envFileOpens collects them for the check at the end.
const PROJECT_ROOT = path.join(__dirname, "..");
const ENV_JS = path.join(PROJECT_ROOT, "config", "env.js");
const envFileOpens = [];

function envWith(vars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-test-envchild-"));
  const probeLog = path.join(dir, "env-probe.log");
  try {
    const result = spawnSync(process.execPath, ["--require", path.join(__dirname, "envReadProbe.js"), "-e", `console.log(JSON.stringify(require(${JSON.stringify(ENV_JS)})))`], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        QC_ENV_PROBE_ROOT: PROJECT_ROOT, QC_ENV_PROBE_LOG: probeLog,
        NODE_ENV: "test", MONGO_URI: "mongodb://x", JWT_SECRET: "y".repeat(40), ...vars
      },
      encoding: "utf8"
    });
    if (fs.existsSync(probeLog)) envFileOpens.push(...fs.readFileSync(probeLog, "utf8").split(/\r?\n/).filter(Boolean));
    if (result.status !== 0) return { error: result.stderr };
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("config/env", () => {
  it("parses ENABLE_REQUEST_LOGS=false as false (was always true)", () => {
    assert.equal(envWith({ ENABLE_REQUEST_LOGS: "false" }).ENABLE_REQUEST_LOGS, false);
    assert.equal(envWith({ ENABLE_REQUEST_LOGS: "0" }).ENABLE_REQUEST_LOGS, false);
    assert.equal(envWith({ ENABLE_REQUEST_LOGS: "true" }).ENABLE_REQUEST_LOGS, true);
    assert.equal(envWith({}).ENABLE_REQUEST_LOGS, true);
  });

  it("boots without Google or Resend credentials", () => {
    const env = envWith({});
    assert.equal(env.googleAuthEnabled, false);
    assert.equal(env.mailEnabled, false);
  });

  it("derives URLs from SITE_URL", () => {
    assert.equal(envWith({ SITE_URL: "http://localhost:3000/" }).SITE_URL, "http://localhost:3000");
  });

  it("rejects a short JWT secret in production", () => {
    assert.match(envWith({ NODE_ENV: "production", JWT_SECRET: "short-but-16-chars" }).error, /at least 32/);
  });

  it("treats blank numeric settings (as in .env.example) as defaults, still rejecting invalid ones", () => {
    const env = envWith({ JOB_CONCURRENCY: "", JOB_MEMORY_LIMIT_MB: "", PORT: " ", MAX_UPLOAD_MB: "" });
    assert.equal(env.error, undefined, env.error);
    assert.equal(env.PORT, 3000);
    assert.equal(env.MAX_UPLOAD_MB, 15);
    assert.ok(env.jobConcurrency >= 1);
    assert.ok(env.jobMemoryLimitMb >= 128);
    assert.equal(envWith({ JOB_CONCURRENCY: "3" }).jobConcurrency, 3);
    assert.match(envWith({ JOB_CONCURRENCY: "0" }).error, /JOB_CONCURRENCY/);
    assert.match(envWith({ JOB_MEMORY_LIMIT_MB: "abc" }).error, /JOB_MEMORY_LIMIT_MB/);
  });

  it("the shipped .env.example is a valid configuration once secrets are filled in", () => {
    const vars = {};
    for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.example"), "utf8").split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (match) vars[match[1]] = match[2];
    }
    const env = envWith({ ...vars, NODE_ENV: "test", MONGO_URI: "mongodb://x", JWT_SECRET: "y".repeat(40) });
    assert.equal(env.error, undefined, env.error);
  });

  it("never reads .env in tests", () => {
    // The repository .env holds real credentials; test mode must ignore it.
    assert.equal(envWith({}).RESEND_API_KEY, undefined);
  });

  it("QA-1a: no config child, in any mode, opens a .env file in the project folder", () => {
    // Production and development load dotenv; from an empty folder it finds nothing.
    assert.match(envWith({ NODE_ENV: "production", JWT_SECRET: "z".repeat(40) }).error, /TWOFA_ENCRYPTION_KEY is required/);
    assert.match(envWith({ NODE_ENV: "development" }).error, /TWOFA_ENCRYPTION_KEY is required/);
    // Covers every child started in this file so far, including the tests above.
    assert.deepEqual(envFileOpens, [], "a child process tried to open the project's .env");
  });
});

describe("page ranges", () => {
  it("parses lists and ranges", () => {
    assert.deepEqual(parsePageSelection("1, 3-5", 6), [0, 2, 3, 4]);
    assert.deepEqual(parsePageGroups("1-2,4", 5).map(g => g.label), ["1-2", "4"]);
  });

  it("rejects out-of-range and malformed input without expanding it", () => {
    const started = Date.now();
    assert.throws(() => parsePageSelection("1-999999999", 3), /between 1 and 3/);
    assert.ok(Date.now() - started < 50);
    assert.throws(() => parsePageSelection("abc", 3), /page numbers like/);
    assert.throws(() => parsePageSelection("3-1", 3), /before the end/);
    assert.throws(() => parsePageSelection("", 3), /Enter the pages/);
    assert.throws(() => parsePageSelection(Array(250).fill("1").join(","), 3), /at most/);
    assert.throws(() => parsePageSelection("1,".repeat(300), 3), /too long/);
  });
});

describe("zip writer", () => {
  it("writes a valid archive with UTF-8 names and correct CRCs", () => {
    const zip = buildZip([{ name: "a.txt", data: Buffer.from("hello") }, { name: "पृष्ठ.pdf", data: Buffer.alloc(1000, 7) }]);
    const entries = readZip(zip);
    assert.deepEqual(entries.map(e => e.name), ["a.txt", "पृष्ठ.pdf"]);
    assert.equal(entries[0].data.toString(), "hello");
  });
});

describe("download headers", () => {
  it("encodes non-ASCII file names safely (RFC 6266)", () => {
    const header = contentDisposition('रिपोर्ट "final".pdf');
    assert.match(header, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    assert.doesNotMatch(header.split(";")[1], /"final"/);
  });

  it("strips query strings from logged URLs (no tokens in logs)", () => {
    assert.equal(stripQuery("/auth-success.html?token=abc"), "/auth-success.html");
  });
});

describe("job pool", () => {
  const pools = [];
  const makePool = opts => {
    const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: 30_000, logger: {}, ...opts });
    pools.push(pool);
    return pool;
  };
  after(() => Promise.all(pools.map(pool => pool.close())));

  async function compressJob(dir) {
    const input = path.join(dir, "in.pdf");
    fs.writeFileSync(input, await fixtures.imagePdf());
    return { inputs: [{ path: input, originalName: "in.pdf" }], options: {}, workDir: dir };
  }

  it("times out a slow job, replaces the worker and keeps working", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-pool-"));
    const pool = makePool({ timeoutMs: 50 });
    await assert.rejects(pool.run("compressPdf", await compressJob(dir)), err => err.code === "PROCESSING_TIMEOUT");
    pool.timeoutMs = 30_000;
    const result = await pool.run("compressPdf", await compressJob(dir));
    assert.ok(fs.existsSync(result.path));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("answers 503 SERVER_BUSY when the queue is full", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-pool-"));
    const pool = makePool({ queueLimit: 1 });
    const payload = await compressJob(dir);
    const first = pool.run("compressPdf", payload);
    const second = pool.run("compressPdf", payload);
    await assert.rejects(pool.run("compressPdf", payload), err => err.status === 503 && err.code === "SERVER_BUSY");
    await Promise.all([first, second]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("surfaces processor errors as HttpErrors", async () => {
    const pool = makePool();
    await assert.rejects(pool.run("splitPdf", { inputs: [{ path: "/does/not/exist.pdf" }], options: {}, workDir: os.tmpdir() }));
    await assert.rejects(pool.run("nope", {}), /Unknown tool/);
  });

  it("drops queued jobs when the client aborts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-pool-"));
    const pool = makePool();
    const payload = await compressJob(dir);
    const running = pool.run("compressPdf", payload);
    const controller = new AbortController();
    const queued = pool.run("compressPdf", payload, { signal: controller.signal });
    controller.abort();
    await assert.rejects(queued, err => err.name === "AbortedError");
    assert.equal(pool.queuedCount, 0);
    await running;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses work after close()", async () => {
    const pool = makePool();
    await pool.close();
    await assert.rejects(pool.run("compressPdf", {}), err => err.code === "SHUTTING_DOWN");
  });
});

// P28-01a: errors from sharp/libvips and the file system get a precise status and
// code; unknown errors stay 500 PROCESSING_FAILED; diagnostics never reach clients.
describe("image error classification (P28-01a)", () => {
  const { classifyImageError, compressImage } = require("../services/processors/image");
  const { HttpError, serializeError, deserializeError } = require("../utils/httpError");
  const { errorHandler } = require("../middleware/errorHandler");
  const sharp = require("sharp");

  const sharpError = message => new Error(message); // sharp throws plain Errors without a code
  const fsError = (code, syscall) => Object.assign(new Error(`${code}: failure, ${syscall} '${path.join(__dirname, "..", "uploads", "x.jpg")}'`), { code, syscall });

  const cases = [
    // Recognised malformed images (messages observed for truncated files).
    ["VipsJpeg: premature end of JPEG image", 422, "INVALID_IMAGE"],
    ["VipsJpeg: premature end of JPEG image\nvips2png: unable to write to target target", 422, "INVALID_IMAGE"],
    ["vipspng: libpng read error", 422, "INVALID_IMAGE"],
    ["Input file has corrupt header: webp: unable to parse image", 422, "INVALID_IMAGE"],
    ["Input file has corrupt header:", 422, "INVALID_IMAGE"],
    ["Input file has corrupt header: VipsJpeg: JPEG datastream contains no image", 422, "INVALID_IMAGE"],
    ["Input file contains unsupported image format", 422, "INVALID_IMAGE"],
    // Pixel limit (existing behaviour) and memory.
    ["Input image exceeds pixel limit", 400, "IMAGE_TOO_LARGE"],
    ["vips_malloc: out of memory allocating 72000000 bytes", 422, "FILE_TOO_COMPLEX"],
    ["VipsJpeg: Insufficient memory allocation", 422, "FILE_TOO_COMPLEX"],
    // Missing input and unknown errors are server-side: 500.
    ["Input file is missing: C:\\app\\uploads\\a.jpg", 500, "PROCESSING_FAILED"],
    ["VipsForeignSave: some new libvips failure", 500, "PROCESSING_FAILED"],
    ["Cannot read properties of undefined (reading 'width')", 500, "PROCESSING_FAILED"]
  ];
  for (const [message, status, code] of cases) {
    it(`${JSON.stringify(message.split("\n")[0])} → ${status} ${code}`, () => {
      const err = classifyImageError(sharpError(message), "compressImage");
      assert.ok(err instanceof HttpError);
      assert.deepEqual([err.status, err.code], [status, code]);
      assert.equal(err.detail.operation, "compressImage");
    });
  }

  for (const [code, syscall] of [["ENOENT", "stat"], ["EBUSY", "open"], ["EPERM", "unlink"], ["ENOSPC", "write"], ["EMFILE", "open"]]) {
    it(`file-system ${code} → 500 PROCESSING_FAILED with the code kept internally`, () => {
      const err = classifyImageError(fsError(code, syscall), "compressImage");
      assert.deepEqual([err.status, err.code], [500, "PROCESSING_FAILED"]);
      assert.equal(err.message, "Processing failed unexpectedly. Please try again.");
      assert.deepEqual([err.detail.code, err.detail.syscall], [code, syscall]);
      assert.doesNotMatch(err.message, /uploads|ENOENT|[A-Z]:\\/);
      assert.ok(!err.detail.message.includes(path.join(__dirname, "..")), "the app directory is redacted in diagnostics");
      assert.match(err.detail.message, /<app>/);
    });
  }

  it("passes HttpErrors through unchanged", () => {
    const original = new HttpError(400, "Quality must be a whole number between 10 and 95.", "INVALID_QUALITY");
    assert.equal(classifyImageError(original, "compressImage"), original);
  });

  it("keeps the diagnostics across the worker boundary, and the user message unchanged", () => {
    const err = classifyImageError(sharpError("VipsJpeg: premature end of JPEG image"), "resizeImage");
    const copy = deserializeError(JSON.parse(JSON.stringify(serializeError(err))));
    assert.ok(copy instanceof HttpError);
    assert.deepEqual([copy.status, copy.code, copy.message], [err.status, err.code, err.message]);
    assert.deepEqual(copy.detail, JSON.parse(JSON.stringify(err.detail)));
  });

  it("through a real worker: a missing input is 500 PROCESSING_FAILED, not the generic fallback", async () => {
    const pool = new JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, logger: {} });
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-img-"));
      const missing = path.join(dir, "gone.jpg");
      await assert.rejects(
        pool.run("compressImage", { inputs: [{ path: missing, originalName: "gone.jpg", size: 100 }], options: {}, workDir: dir }),
        err => {
          assert.ok(err instanceof HttpError, "an HttpError, not a plain Error");
          assert.deepEqual([err.status, err.code], [500, "PROCESSING_FAILED"]);
          assert.ok(!err.message.includes(dir), "no path in the user-facing message");
          // Since Step 2 the path is checked before sharp opens it, so this is a real ENOENT.
          assert.ok(err.detail && err.detail.code === "ENOENT", "diagnostics kept for the log");
          return true;
        });
      // A truncated JPEG through the real worker: 422 with diagnostics.
      const broken = path.join(dir, "broken.jpg");
      const jpeg = await sharp({ create: { width: 800, height: 600, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg().toBuffer();
      fs.writeFileSync(broken, jpeg.subarray(0, jpeg.length >> 1));
      await assert.rejects(
        pool.run("compressImage", { inputs: [{ path: broken, originalName: "b.jpg", size: jpeg.length >> 1 }], options: {}, workDir: dir }),
        err => err.status === 422 && err.code === "INVALID_IMAGE" && /premature end/.test(err.detail.message));
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      await pool.close();
    }
  });

  it("error handler: responds with code and message only, and logs the diagnostics", () => {
    const logged = [];
    const req = { log: { error: (obj, msg) => logged.push(["error", obj, msg]), warn: (obj, msg) => logged.push(["warn", obj, msg]) } };
    const res = {
      headersSent: false, statusCode: 0, body: null, headers: {},
      status(code) { this.statusCode = code; return this; },
      set(key, value) { this.headers[key] = value; return this; },
      json(body) { this.body = body; return this; }
    };
    for (const [message, level] of [["Input file is missing: C:\\app\\uploads\\a.jpg", "error"], ["vipspng: libpng read error", "warn"]]) {
      logged.length = 0;
      errorHandler(classifyImageError(sharpError(message), "compressImage"), req, res, () => {});
      assert.deepEqual(Object.keys(res.body).sort(), ["error", "msg"]);
      assert.deepEqual(Object.keys(res.body.error).sort(), ["code", "message"]);
      assert.doesNotMatch(JSON.stringify(res.body), /uploads|[A-Z]:\\|libpng|missing|stack|detail/i);
      assert.equal(logged.length, 1);
      assert.equal(logged[0][0], level);
      assert.equal(logged[0][1].detail.operation, "compressImage");
    }
  });

  it("compressImage uses the upload's recorded size instead of a second stat", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-img-"));
    try {
      const input = path.join(dir, "in.jpg");
      fs.writeFileSync(input, await fixtures.jpeg(400, 300));
      const result = await compressImage({ inputs: [{ path: input, originalName: "in.jpg", size: 123 }], options: { quality: "60" }, workDir: dir });
      assert.equal(result.stats.inputBytes, 123);
      const fallback = await compressImage({ inputs: [{ path: input, originalName: "in.jpg" }], options: { quality: "60" }, workDir: dir });
      assert.equal(fallback.stats.inputBytes, fs.statSync(input).size, "stat is the fallback when size is missing");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// P28-01b: Image→PDF through a real worker. File-system problems (missing file, a
// directory, unreadable files) are 500 PROCESSING_FAILED; malformed image data is
// 422 INVALID_IMAGE. sharp reports a directory with the same message as an
// undecodable file, so this distinction is tested explicitly.
describe("Image → PDF validation and file-system errors (P28-01b)", () => {
  const { classifyImageError, imagesToPdf, compressImage } = require("../services/processors/image");
  const { HttpError } = require("../utils/httpError");
  const sharp = require("sharp");
  const noisyJpeg = () => sharp({ create: { width: 800, height: 600, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg().toBuffer();

  let pool;
  let dir;
  const job = (...paths) => ({ inputs: paths.map(p => ({ path: p, originalName: path.basename(p) })), options: {}, workDir: dir });
  const run = (tool, payload) => pool.run(tool, payload);
  const failsWith = (status, code, check = () => true) => err => {
    assert.ok(err instanceof HttpError, "an HttpError, not a plain Error");
    assert.deepEqual([err.status, err.code], [status, code]);
    assert.ok(!err.message.includes(dir), "no path in the user-facing message");
    assert.doesNotMatch(err.message, /vips|ENOENT|ENOTREG|EISDIR|stack/i, "no library or system wording in the user-facing message");
    assert.ok(err.detail, "diagnostics kept for the server log");
    return check(err);
  };

  before(() => {
    pool = new JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, logger: {} });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-pdf-"));
  });
  after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("truncated JPEG → 422 INVALID_IMAGE through the worker, diagnostics kept", async () => {
    const jpeg = await noisyJpeg();
    const file = path.join(dir, "cut.jpg");
    fs.writeFileSync(file, jpeg.subarray(0, jpeg.length >> 1));
    await assert.rejects(run("imagesToPdf", job(file)), failsWith(422, "INVALID_IMAGE", err => /premature end/.test(err.detail.message)));
  });

  it("a valid image followed by a missing file → 500 PROCESSING_FAILED (ENOENT)", async () => {
    const good = path.join(dir, "good.jpg");
    fs.writeFileSync(good, await noisyJpeg());
    await assert.rejects(run("imagesToPdf", job(good, path.join(dir, "gone.jpg"))),
      failsWith(500, "PROCESSING_FAILED", err => err.detail.code === "ENOENT"));
  });

  it("a directory → 500 PROCESSING_FAILED, not INVALID_IMAGE (Image → PDF and Compress)", async () => {
    const sub = fs.mkdtempSync(path.join(dir, "sub-"));
    for (const tool of ["imagesToPdf", "compressImage"]) {
      await assert.rejects(run(tool, job(sub)), failsWith(500, "PROCESSING_FAILED", err => err.detail.code === "ENOTREG"));
    }
  });

  it("an undecodable regular file → 422 INVALID_IMAGE (the other side of the distinction)", async () => {
    const junk = path.join(dir, "junk.jpg");
    fs.writeFileSync(junk, Buffer.from("not an image at all"));
    await assert.rejects(run("imagesToPdf", job(junk)),
      failsWith(422, "INVALID_IMAGE", err => /unsupported image format/.test(err.detail.message)));
  });

  it("a GIF passed straight to the processor → 400 UNSUPPORTED_IMAGE (unchanged)", async () => {
    const gif = path.join(dir, "anim.gif");
    fs.writeFileSync(gif, await sharp({ create: { width: 10, height: 10, channels: 3, background: "#000" } }).gif().toBuffer());
    await assert.rejects(imagesToPdf(job(gif)), err => err.status === 400 && err.code === "UNSUPPORTED_IMAGE");
  });

  it("valid upright JPEG through the worker: the PDF embeds the exact uploaded bytes", async () => {
    const { PDFDocument, PDFRawStream, PDFName } = require("pdf-lib");
    const original = await noisyJpeg();
    const file = path.join(dir, "keep.jpg");
    fs.writeFileSync(file, original);
    const result = await run("imagesToPdf", job(file));
    const doc = await PDFDocument.load(fs.readFileSync(result.path));
    const embedded = [...doc.context.enumerateIndirectObjects()].map(([, o]) => o)
      .filter(o => o instanceof PDFRawStream && o.dict.get(PDFName.of("Filter")) === PDFName.of("DCTDecode"));
    assert.equal(embedded.length, 1);
    assert.ok(Buffer.from(embedded[0].contents).equals(original));
  });

  for (const [code, syscall] of [["EACCES", "open"], ["EISDIR", "read"], ["ENOTREG", "stat"]]) {
    it(`classifier: ${code} → 500 PROCESSING_FAILED, even if the message mentions an unsupported format`, () => {
      const err = Object.assign(new Error("Input file contains unsupported image format"), { code, syscall });
      const classified = classifyImageError(err, "imagesToPdf");
      assert.deepEqual([classified.status, classified.code], [500, "PROCESSING_FAILED"]);
    });
  }

  it("compressImage on a regular file still works after the regular-file check", async () => {
    const file = path.join(dir, "ok.jpg");
    fs.writeFileSync(file, await fixtures.jpeg(400, 300));
    const result = await compressImage({ inputs: [{ path: file, originalName: "ok.jpg" }], options: { quality: "60" }, workDir: dir });
    assert.ok(fs.existsSync(result.path));
  });
});
