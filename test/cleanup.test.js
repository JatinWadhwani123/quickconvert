// Step 4 (P28-01): the lifecycle of a tool request's temporary files.
//  * error responses: inputs and the job folder are gone BEFORE the response is sent;
//  * successful downloads: they are removed right after the download, and
//    settled() reports when that has happened (no guessed delays);
//  * a worker stopped mid-job (timeout, client abort, crash): nothing is deleted
//    until the worker has confirmed it exited; if it cannot confirm in time, the
//    files are kept for the periodic sweep and the problem is logged;
//  * interrupted downloads: the file is closed before it is deleted;
//  * transient Windows errors are retried; permanent failures are logged by name only.
const { describe, it, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const { startServer, upload, uploadsLeft, uploadsNow, fixtures, MIME } = require("./helpers");
const jobPool = require("../services/jobPool");
const { cleanupJob, settled } = require("../services/fileToolsService");

const { uploadRoot: UPLOADS } = require("../middleware/upload"); // this process's own upload folder
const LIFECYCLE_WORKER = path.join(__dirname, "workers", "lifecycle.js");
const quiet = { warn() {}, error() {}, info() {} };
// A made-up absolute uploads folder ("<root>/srv/app/uploads"), never touched on disk.
const FAKE_UPLOADS = path.join(path.parse(process.cwd()).root, "srv", "app", "uploads");

let base;
let close;
let realPool;
let pdf;

before(async () => {
  ({ base, close } = await startServer());
  realPool = jobPool.getPool();
  pdf = await fixtures.textPdf(1);
});

after(async () => {
  jobPool.setPool(realPool);
  await close();
  await realPool.close();
});

afterEach(async () => {
  assert.deepEqual(await uploadsLeft(), [], "temporary files must be deleted after every request");
});

// Runs `fn` with a pool that uses the lifecycle stub worker, then restores the real pool.
async function withStubPool(options, fn) {
  const pool = new jobPool.JobPool({ size: 1, queueLimit: 3, timeoutMs: 30_000, workerFile: LIFECYCLE_WORKER, logger: quiet, ...options });
  jobPool.setPool(pool);
  try {
    return await fn(pool);
  } finally {
    jobPool.setPool(realPool);
    await pool.close();
  }
}

const stubRequest = (level, opts) => upload(base, "/compress-pdf-file", [{ data: pdf, type: MIME.pdf, name: "a.pdf" }], { level }, opts);

// Captures console.warn / console.error while `fn` runs (request logging is off in
// tests, so the handler logs cleanup problems to the console).
async function captureConsole(fn) {
  const logged = [];
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => logged.push(["warn", ...args]);
  console.error = (...args) => logged.push(["error", ...args]);
  try {
    await fn();
  } finally {
    Object.assign(console, original);
  }
  return logged;
}

describe("error responses: files are gone before the response is sent", () => {
  const noisyJpeg = () => sharp({ create: { width: 800, height: 600, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg().toBuffer();

  it("damaged image (422 INVALID_IMAGE) on Compress, Resize and Image → PDF", async () => {
    const jpeg = await noisyJpeg();
    const broken = jpeg.subarray(0, jpeg.length >> 1);
    for (const [route, field, fields] of [["/compress-image", "file", {}], ["/resize-image", "file", { mode: "percent", percent: "50" }], ["/convert", "files", {}]]) {
      const res = await upload(base, route, [{ data: broken, type: MIME.jpeg, name: "b.jpg", field }], fields);
      assert.equal(res.status, 422, route);
      assert.deepEqual(uploadsNow(), [], `${route}: nothing may be left when the error arrives (no waiting)`);
    }
  });

  it("corrupt PDF (422) on Compress PDF and Split", async () => {
    const corrupt = Buffer.from("%PDF-1.7\n1 0 obj <<>> garbage without xref or trailer\n");
    for (const [route, fields] of [["/compress-pdf-file", {}], ["/split", { mode: "every", every: "1" }]]) {
      const res = await upload(base, route, [{ data: corrupt, type: MIME.pdf, name: "c.pdf" }], fields);
      assert.ok(res.status >= 400 && res.status < 500, `${route}: ${res.status}`);
      assert.deepEqual(uploadsNow(), [], `${route}: nothing may be left when the error arrives (no waiting)`);
    }
  });
});

describe("successful downloads: cleanup finishes and settled() reports it", () => {
  it("50 back-to-back downloads (Split, Compress image, Image → PDF) leave nothing behind", async () => {
    const five = await fixtures.textPdf(5);
    const jpeg = await fixtures.jpeg(400, 300);
    const requests = [
      () => upload(base, "/split", [{ data: five, type: MIME.pdf, name: "s.pdf" }], { mode: "every", every: "2" }),
      () => upload(base, "/compress-image", [{ data: jpeg, type: MIME.jpeg, name: "p.jpg" }], { quality: "60" }),
      () => upload(base, "/convert", [{ data: jpeg, type: MIME.jpeg, name: "p.jpg", field: "files" }])
    ];
    for (let i = 0; i < 50; i += 1) {
      const res = await requests[i % requests.length]();
      assert.equal(res.status, 200, `request ${i}`);
      assert.deepEqual(await uploadsLeft(), [], `request ${i}: files left after the download`);
    }
  });
});

describe("a worker stopped mid-job", () => {
  it("timeout: 503 PROCESSING_TIMEOUT only after the worker has stopped and its folder is gone", async () => {
    await withStubPool({ timeoutMs: 400 }, async () => {
      const res = await stubRequest("keepWriting");
      assert.equal(res.status, 503);
      assert.equal(res.json.error.code, "PROCESSING_TIMEOUT");
      assert.deepEqual(uploadsNow(), [], "the folder the worker was writing into is gone when the 503 arrives");
    });
  });

  it("worker crash: 500 PROCESSING_FAILED after its files are removed", async () => {
    await withStubPool({}, async () => {
      const res = await stubRequest("crash");
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, "PROCESSING_FAILED");
      assert.deepEqual(uploadsNow(), [], "nothing left when the error arrives");
    });
  });

  it("client disconnects while the worker is writing: job cancelled, files removed after the worker stopped", async () => {
    await withStubPool({}, async pool => {
      const controller = new AbortController();
      const pending = stubRequest("keepWriting", { signal: controller.signal }).catch(err => err);
      await waitFor(() => pool.stats().active === 1);
      await waitFor(() => uploadsNow().some(name => name.startsWith("job-")));
      controller.abort();
      assert.equal((await pending).name, "AbortError");
      assert.deepEqual(await settled(), { settled: true, pending: 0 });
      assert.deepEqual(uploadsNow(), []);
      const next = await stubRequest("ok");
      assert.equal(next.status, 200, "the pool keeps working after the cancelled job");
    });
  });

  it("[simulated] stop not confirmed: response sent, files and in-use registration HELD (even past an expired sweep) until workerExited, then cleaned", async () => {
    // A stand-in pool: the job writes into its folder, then fails as a timed-out job
    // whose stop could not be confirmed. workerExited is resolved by the test.
    let exited;
    const workerExited = new Promise(resolve => { exited = resolve; });
    const { HttpError } = require("../utils/httpError");
    const fakePool = {
      run: async (tool, payload) => {
        fs.writeFileSync(path.join(payload.workDir, "partial-output.bin"), Buffer.alloc(1024));
        const err = new HttpError(503, "This file took too long to process. Try a smaller file.", "PROCESSING_TIMEOUT");
        Object.defineProperty(err, "workerStopped", { value: Promise.resolve(false), enumerable: false });
        Object.defineProperty(err, "workerExited", { value: workerExited, enumerable: false });
        throw err;
      },
      close: async () => {}
    };
    const { inUsePaths, heldJobs } = require("../services/fileToolsService");
    const { cleanupUploads } = require("../utils/fileCleanup");
    let job;
    const logged = await captureConsole(async () => {
      jobPool.setPool(fakePool);
      try {
        const res = await stubRequest("keepWriting");
        assert.equal(res.status, 503, "the user still gets the timeout response");
        assert.equal(res.json.error.code, "PROCESSING_TIMEOUT");
        const result = await settled({ timeoutMs: 2000 });
        assert.equal(result.settled, true, "settled() does not wait for a held job");
        [job] = uploadsNow().filter(name => name.startsWith("job-"));
        assert.ok(job, "the job folder is kept");
        assert.ok(inUsePaths().has(path.join(UPLOADS, job)), "still registered as in use");
        assert.equal(heldJobs(), 1);
        const old = new Date(Date.now() - 3 * 3600_000);
        fs.utimesSync(path.join(UPLOADS, job), old, old);
        await cleanupUploads({ logger: quiet, olderThanMs: 0 });
        assert.ok(fs.existsSync(path.join(UPLOADS, job, "partial-output.bin")), "an expired sweep never touches it");
        exited(true); // the worker has now really exited
        await waitFor(() => heldJobs() === 0, 10_000);
        assert.ok(!fs.existsSync(path.join(UPLOADS, job)), "cleaned once the worker exited");
        assert.ok(!inUsePaths().has(path.join(UPLOADS, job)), "released only after cleanup");
      } finally {
        jobPool.setPool(realPool);
      }
    });
    const entry = logged.find(([level, , message]) => level === "error" && /did not confirm it stopped/.test(message));
    assert.ok(entry, "the held files are logged");
    assert.equal(entry[1].item, job);
    assert.ok(!JSON.stringify(entry).includes(UPLOADS) && !JSON.stringify(entry).includes(os.tmpdir()), "no full path in the log");
  });

  it("[genuine] real worker, stop not confirmed in time (terminateWaitMs 0): files held, then removed automatically once the real worker has exited", async () => {
    const logged = await captureConsole(async () => {
      await withStubPool({ timeoutMs: 400, terminateWaitMs: 0 }, async () => {
        const res = await stubRequest("keepWriting");
        assert.equal(res.status, 503, "the user still gets the timeout response");
        await settled();
        const { heldJobs } = require("../services/fileToolsService");
        await waitFor(() => heldJobs() === 0 && !uploadsNow().some(name => name.startsWith("job-")), 10_000);
      });
    });
    assert.ok(logged.some(([level, , message]) => level === "error" && /did not confirm it stopped/.test(message)));
  });

  it("the pool's rejection carries a confirmation that resolves true once the worker exited", async () => {
    const pool = new jobPool.JobPool({ size: 1, queueLimit: 2, timeoutMs: 200, workerFile: LIFECYCLE_WORKER, logger: quiet });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-life-"));
    try {
      const err = await pool.run("compressPdf", { inputs: [], options: { level: "keepWriting" }, workDir: dir }).catch(e => e);
      assert.equal(err.code, "PROCESSING_TIMEOUT");
      assert.equal(await err.workerStopped, true);
      assert.equal(await err.workerExited, true, "the unbounded confirmation resolves too once the worker is gone");
      assert.ok(!Object.keys(err).includes("workerStopped") && !Object.keys(err).includes("workerExited"), "not enumerable: never serialised or logged");
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("interrupted download", () => {
  it("client disconnects part-way through a 32 MB download: file closed, then removed", async () => {
    await withStubPool({}, async () => {
      const logged = await captureConsole(async () => {
        const controller = new AbortController();
        const form = new FormData();
        form.append("file", new Blob([pdf], { type: MIME.pdf }), "a.pdf");
        form.append("level", "big");
        const res = await fetch(`${base}/compress-pdf-file`, { method: "POST", body: form, signal: controller.signal });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-length"), String(32 * 1024 * 1024), "Content-Length is unchanged");
        const reader = res.body.getReader();
        await reader.read(); // the download has started
        controller.abort();
        await reader.closed.catch(() => {});
        assert.deepEqual(await settled(), { settled: true, pending: 0 });
      });
      assert.deepEqual(uploadsNow(), []);
      assert.ok(!logged.some(([, , message]) => /cleanup failed/i.test(String(message))), "removed without a cleanup failure");
    });
  });
});

describe("upload interrupted before the handler runs", () => {
  it("multer removes the partly written upload", async () => {
    const { port } = new URL(base);
    await new Promise(resolve => {
      const req = http.request({ host: "127.0.0.1", port, path: "/compress-pdf-file", method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=XyZ", "Content-Length": String(4 * 1024 * 1024) } });
      req.on("error", () => resolve());
      req.on("close", resolve);
      req.write("--XyZ\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.pdf\"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n");
      req.write(Buffer.alloc(512 * 1024, 0x20));
      setTimeout(() => req.destroy(), 200);
    });
    // multer deletes the partial file itself, outside the tool handler, so this one
    // check waits (bounded) for that deletion; the final assertion is still strict.
    await waitFor(() => uploadsNow().length === 0, 5000).catch(() => {});
    assert.deepEqual(uploadsNow(), []);
  });
});

describe("cleanupJob: retries and failure logging", () => {
  const fsError = code => Object.assign(new Error(`${code}: busy`), { code });

  it("retries a transient EBUSY and then succeeds, with nothing logged", async () => {
    const calls = [];
    const logs = [];
    const rm = async target => {
      calls.push(target);
      if (calls.length <= 2) throw fsError("EBUSY");
    };
    const failures = await cleanupJob({ workDir: "/srv/app/uploads/job-abc", tool: "splitPdf", logger: { warn: (...a) => logs.push(a) }, rm });
    assert.deepEqual(failures, []);
    assert.equal(calls.length, 3);
    assert.deepEqual(logs, []);
  });

  it("a permanent failure is logged with the item's name and code only, never a full path", async () => {
    const logs = [];
    const rm = async () => { throw fsError("EPERM"); };
    const failures = await cleanupJob({
      // Built with this platform's separators (path.join), so the test runs on Linux too.
      files: [{ path: path.join(FAKE_UPLOADS, "1796-upload.pdf") }], workDir: path.join(FAKE_UPLOADS, "job-xyz"),
      tool: "splitPdf", logger: { warn: (...a) => logs.push(a) }, rm
    });
    assert.equal(failures.length, 2);
    assert.equal(logs.length, 2);
    for (const [fields, message] of logs) {
      assert.match(message, /cleanup failed/);
      assert.equal(fields.code, "EPERM");
      assert.ok(["1796-upload.pdf", "job-xyz"].includes(fields.item));
      assert.ok(!JSON.stringify(fields).includes("srv"), "no full path");
    }
  });

  it("a non-transient error is not retried", async () => {
    let calls = 0;
    const rm = async () => { calls += 1; throw fsError("EINVAL"); };
    const failures = await cleanupJob({ workDir: "/x/job-1", logger: quiet, rm });
    assert.equal(calls, 1);
    assert.equal(failures[0].code, "EINVAL");
  });
});

describe("settled() for shutdown", () => {
  it("gives up at its deadline with an accurate pending count, then settles once the request ends", async () => {
    await withStubPool({}, async pool => {
      const controller = new AbortController();
      const pending = stubRequest("keepWriting", { signal: controller.signal }).catch(err => err);
      await waitFor(() => pool.stats().active === 1);
      const started = Date.now();
      assert.deepEqual(await settled({ timeoutMs: 150 }), { settled: false, pending: 1 });
      assert.ok(Date.now() - started < 1000, "returns at the deadline instead of blocking");
      controller.abort();
      await pending;
      assert.deepEqual(await settled({ timeoutMs: 10_000 }), { settled: true, pending: 0 });
    });
  });
});

async function waitFor(condition, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
