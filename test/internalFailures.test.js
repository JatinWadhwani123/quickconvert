// P28-01 follow-up: unexpected server-side failures outside the image processor.
//
// Before this change these paths reached the user as the error handler's anonymous
// fallback (500 INTERNAL_SERVER_ERROR), and a plain Error from a worker lost its
// code, syscall and path on the way to the main thread:
//   * storing an upload / reading it to detect its type (middleware/upload.js);
//   * creating the job folder (mkdtemp) and the result's stat (fileToolsService.js);
//   * loading a tool's processor module in the worker (services/worker.js).
// Each now gives 500 PROCESSING_FAILED with a fixed message, keeps the diagnostics
// (operation, code, syscall, path) server-side, and still cleans up.
//
// [genuine route, injected failure] The failures are injected in THIS process
// (the test server runs in-process): a file-system call is redirected to a path
// that does not exist, so the error is a real one from the OS. Only uploads/p-<own
// id>/ of this process is used; nothing else in uploads/ is touched.
const helpers = require("./helpers"); // must be first: test environment
const { describe, it, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const multer = require("multer");

const { startServer, upload, uploadsLeft, fixtures, MIME } = helpers;
const jobPool = require("../services/jobPool");
const { uploadRoot, classifyUploadError } = require("../middleware/upload");
const { HttpError, serializeError, deserializeError, processingFailed, isFileSystemError } = require("../utils/httpError");

const APP_ROOT = path.join(__dirname, "..");
const GENERIC = "Processing failed unexpectedly. Please try again.";
const FAILING_LOAD_WORKER = path.join(__dirname, "workers", "failingProcessorLoad.js");
const quiet = { warn() {}, error() {}, info() {} };
const missingDir = () => path.join(uploadRoot, `no-such-dir-${crypto.randomBytes(4).toString("hex")}`);

let base;
let close;
let realPool;
let jpeg;

before(async () => {
  ({ base, close } = await startServer());
  realPool = jobPool.getPool();
  jpeg = await fixtures.jpeg();
});

after(async () => {
  jobPool.setPool(realPool);
  await close();
  await realPool.close();
});

afterEach(async () => {
  assert.deepEqual(await uploadsLeft(), [], "temporary files must be deleted after every request");
});

// Captures console.error / console.warn while fn runs (request logging is off in
// tests, so the error handler logs classified failures to the console).
async function captureConsole(fn) {
  const logged = [];
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => logged.push(["warn", ...args]);
  console.error = (...args) => logged.push(["error", ...args]);
  try {
    return { result: await fn(), logged };
  } finally {
    Object.assign(console, original);
  }
}

// Replaces obj[key] while fn runs.
async function withStub(obj, key, replacement, fn) {
  const original = obj[key];
  obj[key] = replacement(original);
  try {
    return await fn();
  } finally {
    obj[key] = original;
  }
}

// The response is the classified 500 with only the fixed code and message: no
// path, stack, system error code or library wording.
function assertProcessingFailed(res) {
  assert.equal(res.status, 500);
  assert.deepEqual(res.json.error, { code: "PROCESSING_FAILED", message: GENERIC });
  assert.equal(res.json.msg, GENERIC);
  const body = res.body.toString();
  for (const leak of [APP_ROOT, uploadRoot, os.tmpdir(), "node_modules", "sharp", "ENOENT", "EIO", "ERR_DLOPEN", "syscall", "stack", "mkdtemp", "    at "]) {
    assert.ok(!body.includes(leak), `the response must not contain ${JSON.stringify(leak)}`);
  }
}

// The diagnostics the error handler logged for this failure (server-side only).
function loggedDetail(logged, operation) {
  const entry = logged.find(([level, text, json]) => level === "error" && /^File processing error PROCESSING_FAILED/.test(text)
    && typeof json === "string" && json.includes(`"operation":"${operation}"`));
  assert.ok(entry, `the failure is logged with its operation (${operation})`);
  return JSON.parse(entry[2]);
}

const compress = () => upload(base, "/compress-image", [{ data: jpeg, type: MIME.jpeg, name: "photo.jpg" }], { quality: "70" });

describe("[genuine route, injected failure] upload stage (P28-01)", () => {
  it("storing the upload fails (file system) → 500 PROCESSING_FAILED, nothing left behind", async () => {
    let failedPath = null;
    const { result: res, logged } = await captureConsole(() =>
      withStub(fs, "createWriteStream", real => (target, ...rest) => {
        if (path.dirname(target) !== uploadRoot) return real(target, ...rest);
        failedPath = path.join(missingDir(), path.basename(target));
        return real(failedPath, ...rest);
      },
      compress));
    assertProcessingFailed(res);
    const detail = loggedDetail(logged, "storeUpload");
    assert.deepEqual([detail.code, detail.syscall], ["ENOENT", "open"]);
    // Exactly the failing path, with the app folder shortened if it is inside it (tests
    // keep uploads in an isolated temporary folder, test/isolatedUploads.js).
    assert.ok(failedPath, "the upload was stored through the stub");
    assert.equal(detail.path, failedPath.split(APP_ROOT).join("<app>"), "the path is kept");
  });

  it("reading the stored upload to detect its type fails → 500 PROCESSING_FAILED, the upload removed", async () => {
    let failed = 0;
    const { result: res, logged } = await captureConsole(() =>
      withStub(fs.promises, "open", real => async (target, ...rest) => {
        if (typeof target === "string" && path.dirname(target) === uploadRoot) {
          failed += 1;
          return real(path.join(missingDir(), path.basename(target)), ...rest);
        }
        return real(target, ...rest);
      }, compress));
    assert.equal(failed, 1, "the type detector read the stored upload (and failed)");
    assertProcessingFailed(res);
    const detail = loggedDetail(logged, "detectFileType");
    assert.deepEqual([detail.code, detail.syscall], ["ENOENT", "open"]);
  });
});

describe("[genuine route, injected failure] job folder and result (P28-01)", () => {
  it("creating the job folder fails → 500 PROCESSING_FAILED, no job started, the upload removed", async () => {
    const runs = [];
    const pool = jobPool.getPool();
    const { result: res, logged } = await captureConsole(() =>
      withStub(pool, "run", real => (...args) => { runs.push(args[0]); return real.apply(pool, args); }, () =>
        withStub(fs.promises, "mkdtemp", real => (prefix, ...rest) =>
          prefix === path.join(uploadRoot, "job-") ? real(path.join(missingDir(), "job-"), ...rest) : real(prefix, ...rest),
        compress)));
    assertProcessingFailed(res);
    assert.deepEqual(runs, [], "no job was handed to the pool");
    const detail = loggedDetail(logged, "createJobFolder");
    assert.deepEqual([detail.code, detail.syscall], ["ENOENT", "mkdtemp"]);
  });

  it("the result cannot be stat'ed → 500 PROCESSING_FAILED (nothing sent yet), job folder and upload removed", async () => {
    let failed = 0;
    const { result: res, logged } = await captureConsole(() =>
      withStub(fs.promises, "stat", real => (target, ...rest) => {
        const inJob = typeof target === "string" && path.basename(path.dirname(target)).startsWith("job-")
          && path.dirname(path.dirname(target)) === uploadRoot;
        if (inJob && failed === 0) {
          failed += 1;
          return real(path.join(missingDir(), path.basename(target)), ...rest);
        }
        return real(target, ...rest);
      }, compress));
    assert.equal(failed, 1, "the result's stat was the call that failed");
    assertProcessingFailed(res);
    const detail = loggedDetail(logged, "statResult");
    assert.deepEqual([detail.code, detail.syscall], ["ENOENT", "stat"]);
  });
});

describe("[genuine worker, injected failure] processor module cannot load (P28-01)", () => {
  it("through the route: 500 PROCESSING_FAILED, diagnostics kept, the worker keeps serving", async () => {
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 3, timeoutMs: 30_000, workerFile: FAILING_LOAD_WORKER, logger: quiet });
    jobPool.setPool(pool);
    try {
      const { result: res, logged } = await captureConsole(compress);
      assertProcessingFailed(res);
      const detail = loggedDetail(logged, "loadProcessor:compressImage");
      assert.equal(detail.code, "ERR_DLOPEN_FAILED");
      assert.match(detail.message, /Could not load the "sharp" module/);
      assert.ok(detail.message.includes("<app>") && !detail.message.includes(APP_ROOT), "the app folder is shortened in the log");
      // A load failure is reported, not a crash: the same worker answers the next job.
      const second = await captureConsole(compress);
      assertProcessingFailed(second.result);
      assert.equal(pool.stats().healthy, true);
      assert.equal(pool.slots.length, 1);
      assert.equal(pool.slots[0].failures, 0, "no worker crash or restart");
    } finally {
      jobPool.setPool(realPool);
      await pool.close();
    }
  });
});

describe("error metadata across the worker boundary (P28-01)", () => {
  it("a plain file-system error keeps name, code, errno, syscall, path and cause through structured clone", async () => {
    const missing = path.join(os.tmpdir(), `qc-p2801-${crypto.randomBytes(4).toString("hex")}`, "gone.pdf");
    const fsErr = await fs.promises.stat(missing).catch(err => err);
    const err = new Error("Reading the input failed", { cause: fsErr });
    Object.assign(err, { code: fsErr.code, errno: fsErr.errno, syscall: fsErr.syscall, path: fsErr.path });
    const copy = deserializeError(structuredClone(serializeError(err)));
    assert.ok(!(copy instanceof HttpError));
    assert.deepEqual(
      [copy.name, copy.message, copy.code, copy.errno, copy.syscall, copy.path],
      [err.name, err.message, "ENOENT", fsErr.errno, "stat", missing]);
    assert.equal(copy.stack, err.stack);
    assert.ok(copy.cause instanceof Error);
    assert.deepEqual([copy.cause.message, copy.cause.code, copy.cause.syscall, copy.cause.path], [fsErr.message, "ENOENT", "stat", missing]);
  });

  it("non-serialisable fields are dropped instead of breaking the message", () => {
    const err = Object.assign(new Error("odd"), { code: { nested: true }, syscall: () => {}, cause: "a string cause" });
    const data = serializeError(err);
    assert.doesNotThrow(() => structuredClone(data));
    const copy = deserializeError(structuredClone(data));
    assert.deepEqual([copy.code, copy.syscall, copy.cause.message], [undefined, undefined, "a string cause"]);
  });

  it("through the real worker: a plain error from a processor arrives with its code, syscall and path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-p2801-"));
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, engineRecordsDir: path.join(dir, "records"), logger: quiet });
    try {
      const missing = path.join(dir, "a.pdf");
      await assert.rejects(
        pool.run("mergePdf", { inputs: [{ path: missing, originalName: "a.pdf" }, { path: path.join(dir, "b.pdf"), originalName: "b.pdf" }], options: {}, workDir: dir }),
        err => {
          assert.ok(!(err instanceof HttpError), "merge does not classify it (out of scope): still a plain Error");
          assert.deepEqual([err.code, err.syscall, err.path], ["ENOENT", "open", missing]);
          assert.equal(typeof err.errno, "number");
          return true;
        });
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("classification rules (P28-01)", () => {
  const fsError = Object.assign(new Error(`EACCES: permission denied, open '${path.join(APP_ROOT, "uploads", "x.jpg")}'`), {
    code: "EACCES", errno: -13, syscall: "open", path: path.join(APP_ROOT, "uploads", "x.jpg")
  });

  it("processingFailed: fixed 500 message, diagnostics with the app folder shortened", () => {
    const err = processingFailed(fsError, "storeUpload");
    assert.ok(err instanceof HttpError);
    assert.deepEqual([err.status, err.code, err.message], [500, "PROCESSING_FAILED", GENERIC]);
    assert.deepEqual([err.detail.operation, err.detail.code, err.detail.errno, err.detail.syscall], ["storeUpload", "EACCES", -13, "open"]);
    assert.equal(err.detail.path, path.join("<app>", "uploads", "x.jpg"));
    assert.ok(!JSON.stringify(err.detail).includes(APP_ROOT));
  });

  it("processingFailed passes intentional HttpErrors through unchanged", () => {
    for (const original of [new HttpError(400, "No file uploaded.", "NO_FILE"), new HttpError(503, "busy", "SERVER_BUSY"), new HttpError(422, "bad", "INVALID_IMAGE")]) {
      assert.equal(processingFailed(original, "x"), original);
    }
  });

  it("isFileSystemError: only local file-system errors, never request-stream or client errors", () => {
    assert.equal(isFileSystemError(fsError), true);
    assert.equal(isFileSystemError(Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "write" })), true);
    assert.equal(isFileSystemError(Object.assign(new Error("aborted"), { code: "ECONNRESET", syscall: "read" })), false);
    assert.equal(isFileSystemError(Object.assign(new Error("aborted"), { code: "ECONNRESET" })), false);
    assert.equal(isFileSystemError(new Error("Unexpected end of form")), false);
    assert.equal(isFileSystemError(Object.assign(new HttpError(400, "x", "Y"), { syscall: "open" })), false);
  });

  it("classifyUploadError keeps multer limit errors, HttpErrors and malformed-form errors as they were", () => {
    const limit = new multer.MulterError("LIMIT_FILE_SIZE", "file");
    const http = new HttpError(400, "not supported", "INVALID_EXTENSION");
    const form = new Error("Unexpected end of form");
    for (const err of [limit, http, form]) assert.equal(classifyUploadError(err), err);
    const classified = classifyUploadError(fsError);
    assert.deepEqual([classified.status, classified.code, classified.detail.operation], [500, "PROCESSING_FAILED", "storeUpload"]);
  });
});

describe("intentional client errors are unchanged (P28-01)", () => {
  const send = (files, fields = {}, route = "/compress-image") => upload(base, route, files, fields);
  const cases = [
    ["wrong extension", () => send([{ data: jpeg, type: "image/gif", name: "a.gif" }]), 400, "INVALID_EXTENSION"],
    ["text renamed .jpg", () => send([{ data: Buffer.from("plain text"), type: MIME.jpeg, name: "fake.jpg" }]), 400, "INVALID_FILE_TYPE"],
    ["empty file", () => send([{ data: Buffer.alloc(0), type: MIME.jpeg, name: "empty.jpg" }]), 400, "EMPTY_FILE"],
    ["no file", () => send([]), 400, "NO_FILE"],
    ["unexpected field", () => upload(base, "/compress-image", [{ data: jpeg, type: MIME.jpeg, name: "a.jpg", field: "other" }]), 400, "LIMIT_UNEXPECTED_FILE"],
    ["file over the per-file limit", () => send([{ data: Buffer.alloc(6 * 1024 * 1024), type: MIME.jpeg, name: "big.jpg" }]), 413, "LIMIT_FILE_SIZE"],
    ["invalid quality (from the worker)", () => send([{ data: jpeg, type: MIME.jpeg, name: "a.jpg" }], { quality: "500" }), 400, "INVALID_QUALITY"]
  ];
  for (const [name, request, status, code] of cases) {
    it(`${name} → ${status} ${code}`, async () => {
      const res = await request();
      assert.equal(res.status, status);
      assert.equal(res.json.error.code, code);
    });
  }

  it("a valid image still compresses (200)", async () => {
    const res = await compress();
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.jpeg);
  });
});

// P28-01 R1/R2: whatever a library puts in an error's name or message (or its
// cause's), the error still crosses a worker boundary and the diagnostics are built.
describe("safe error serialization and diagnostics (P28-01 R1/R2)", () => {
  const { MessageChannel } = require("worker_threads");
  const UNPRINTABLE = "[unprintable]";
  const throwing = { toString() { throw new Error("no text"); } };
  const throwingPrimitive = { [Symbol.toPrimitive]() { throw new Error("no primitive"); } };

  // Fails (DataCloneError) if the value cannot be posted to a worker thread.
  function postable(value) {
    const { port1, port2 } = new MessageChannel();
    try {
      port1.postMessage(value);
    } finally {
      port1.close();
      port2.close();
    }
    return structuredClone(value);
  }
  const withCause = cause => Object.assign(new Error("outer"), { cause });
  const causeOf = cause => deserializeError(postable(serializeError(withCause(cause)))).cause;

  it("a cause with a non-string name", () => {
    assert.equal(causeOf({ name: 42, message: "m" }).name, "42");
    assert.equal(causeOf({ name: { toString: () => "CustomName" }, message: "m" }).name, "CustomName");
    assert.equal(causeOf({ name: 42, message: "m" }).message, "m");
  });

  it("a cause with a non-string message", () => {
    assert.equal(causeOf({ name: "E", message: 123 }).message, "123");
    assert.equal(causeOf({ name: "E", message: { a: 1 } }).message, "[object Object]");
    assert.equal(causeOf({ name: "E", message: true }).message, "true");
  });

  it("a cause with a Symbol or function name/message, also further down the chain", () => {
    const fn = () => "x";
    const cause = causeOf({ name: Symbol("sym"), message: fn, cause: { name: fn, message: Symbol("deep") } });
    assert.equal(cause.name, "Symbol(sym)");
    assert.equal(cause.message, String(fn));
    assert.deepEqual([cause.cause.name, cause.cause.message], [String(fn), "Symbol(deep)"]);
  });

  it("a value whose string conversion throws (or a getter that throws) still serializes", () => {
    const noProto = Object.create(null); // String() throws: no toString
    const cause = causeOf({ name: throwing, message: throwingPrimitive, cause: { name: noProto, message: "inner" } });
    assert.deepEqual([cause.name, cause.message], [UNPRINTABLE, UNPRINTABLE]);
    assert.deepEqual([cause.cause.name, cause.cause.message], [UNPRINTABLE, "inner"]);
    const getter = Object.defineProperty({ message: "kept" }, "name", { get() { throw new Error("getter"); } });
    const fromGetter = causeOf(getter);
    assert.equal(fromGetter.message, "kept");
    assert.equal(fromGetter.name, "Error", "an unreadable name is absent, so the rebuilt Error keeps its default");
  });

  it("diagnostics: a non-string error name (or message) still gives text fields, postable, with redaction", () => {
    for (const [name, expected] of [[Symbol("n"), "Symbol(n)"], [() => 1, String(() => 1)], [7, "7"], [throwing, UNPRINTABLE]]) {
      const err = Object.assign(new Error(`EIO: i/o error, open '${path.join(APP_ROOT, "uploads", "a.jpg")}'`), { name, code: "EIO", syscall: "open" });
      const failure = processingFailed(err, "storeUpload");
      const detail = postable(failure.detail);
      assert.equal(detail.name, expected);
      assert.equal(detail.message, `EIO: i/o error, open '${path.join("<app>", "uploads", "a.jpg")}'`);
      assert.deepEqual([detail.operation, detail.code, detail.syscall], ["storeUpload", "EIO", "open"]);
      assert.ok(!JSON.stringify(detail).includes(APP_ROOT));
      // The whole HttpError crosses the boundary too, and the response fields are unchanged.
      const copy = deserializeError(postable(serializeError(failure)));
      assert.deepEqual([copy.status, copy.code, copy.message], [500, "PROCESSING_FAILED", GENERIC]);
    }
    const odd = Object.assign(Object.create(null), { message: Symbol("m"), syscall: "open" });
    assert.equal(postable(processingFailed(odd, "x").detail).message, "Symbol(m)");
    const unprintable = Object.assign(Object.create(null), { syscall: "open" }); // no message, String() throws
    assert.equal(postable(processingFailed(unprintable, "x").detail).message, UNPRINTABLE);
  });

  it("ordinary errors serialize exactly as before", async () => {
    const missing = path.join(os.tmpdir(), `qc-p2801-${crypto.randomBytes(4).toString("hex")}`, "gone.pdf");
    const fsErr = await fs.promises.stat(missing).catch(err => err);
    const err = Object.assign(new TypeError("outer failure", { cause: new RangeError("inner", { cause: fsErr }) }), { code: "E_OUTER" });
    assert.deepEqual(postable(serializeError(err)), {
      isHttpError: false, message: "outer failure", name: "TypeError", stack: err.stack, code: "E_OUTER",
      cause: {
        name: "RangeError", message: "inner",
        cause: { name: "Error", message: fsErr.message, code: "ENOENT", errno: fsErr.errno, syscall: "stat", path: missing }
      }
    });
    const http = new HttpError(400, "No file uploaded.", "NO_FILE");
    assert.deepEqual(serializeError(http), { isHttpError: true, status: 400, message: "No file uploaded.", code: "NO_FILE" });
    const detail = processingFailed(fsErr, "statResult").detail;
    assert.deepEqual([detail.name, detail.message, detail.code, detail.errno, detail.syscall], ["Error", fsErr.message, "ENOENT", fsErr.errno, "stat"]);
    assert.equal(detail.stack, fsErr.stack.split(APP_ROOT).join("<app>"), "the stack as before: with the app folder shortened");
  });
});

// P28-01 follow-up: a TOP-LEVEL error whose own name or message is not text (a
// Symbol, a function) or that cannot be converted at all. Through the real worker:
// worker.js catch → serializeError → parentPort.postMessage → JobPool. Before a fix,
// serializeError throws (reading .stack formats it with the Symbol name) or the
// message cannot be cloned (DataCloneError): the worker dies of an unhandled
// rejection, the job gets the crash response instead of its own error, and three
// such jobs in a row make the pool report itself unavailable.
describe("[genuine worker] top-level error serialization (P28-01 follow-up)", () => {
  const THROWING_WORKER = path.join(__dirname, "workers", "throwingProcessor.js");

  async function runKind(kind) {
    const crashes = [];
    const logger = { warn() {}, info() {}, error: (fields, message) => crashes.push({ message, err: fields?.err?.message }) };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-p2801-"));
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 2, timeoutMs: 30_000, workerFile: THROWING_WORKER, engineRecordsDir: path.join(dir, "records"), logger });
    try {
      const error = await pool.run("mergePdf", { kind }).then(() => null, err => err);
      await new Promise(resolve => setTimeout(resolve, 300)); // a crash is reported within this
      return { error, crashes, failures: pool.slots[0].failures, healthy: pool.healthy };
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("control: an ordinary processor error arrives with its own fields; the worker keeps running", async () => {
    const { error, crashes, failures } = await runKind("ordinary");
    assert.ok(!(error instanceof HttpError));
    assert.deepEqual([error.name, error.message, error.code, error.errno, error.syscall, error.path], ["Error", "processor failed", "E_ORDINARY", -2, "open", "/srv/in.pdf"]);
    assert.match(error.stack, /processor failed/);
    assert.deepEqual([crashes, failures], [[], 0]);
  });

  const odd = [
    ["a Symbol name", "symbolName", { name: "Symbol(odd)", message: "processor failed" }],
    ["a function name", "functionName", { name: String(() => 1), message: "processor failed" }],
    ["a Symbol message", "symbolMessage", { name: "Error", message: "Symbol(m)" }],
    ["a thrown value that cannot be converted to text", "nullPrototype", { message: "[unprintable]" }]
  ];
  for (const [label, kind, expected] of odd) {
    it(`${label}: the job gets its own error, as text, and the worker does not crash`, async () => {
      const { error, crashes, failures } = await runKind(kind);
      assert.deepEqual(crashes, [], "no worker crash is logged");
      assert.equal(failures, 0, "the worker was not restarted");
      assert.ok(!(error instanceof HttpError), "the processor's own error, not the worker-crash response");
      assert.equal(typeof error.name, "string");
      assert.equal(typeof error.message, "string");
      for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, key);
    });
  }

  it("through the route, an ordinary processor error still gives the generic 500 (unchanged behaviour)", async () => {
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 3, timeoutMs: 30_000, workerFile: THROWING_WORKER, logger: quiet });
    jobPool.setPool(pool);
    try {
      const pdf = await fixtures.textPdf(1);
      const { result: res } = await captureConsole(() => upload(base, "/merge",
        [{ data: pdf, type: MIME.pdf, name: "a.pdf", field: "files" }, { data: pdf, type: MIME.pdf, name: "b.pdf", field: "files" }])); // no kind through the route: a plain Error
      assert.equal(res.status, 500);
      assert.deepEqual(res.json.error, { code: "INTERNAL_SERVER_ERROR", message: "Something went wrong. Please try again." });
      assert.ok(!res.body.toString().includes("processor failed"), "the processor's message is not sent");
    } finally {
      jobPool.setPool(realPool);
      await pool.close();
    }
  });
});
