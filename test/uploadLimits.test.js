// Phase 4 Stage 4.2: GET /api/limits tells the browser the upload limits in bytes,
// exactly as middleware/upload.js enforces them, so the browser can refuse an
// oversized selection before sending anything. These tests check the values, that a
// file or task exactly at a limit passes the server's size checks (the browser uses
// the same boundary), that the endpoint sits behind the app-wide rate limiter, and
// that a cancelled upload still counts toward the upload rate limit (unchanged).
//
// Rate limiting is normally skipped in tests; this file turns it on for its own
// requests only (QC_TEST_RATE_LIMITS is read per request).
process.env.QC_TEST_RATE_LIMITS = "1";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { startServer, upload, uploadsLeft } = require("./helpers");

const MB = 1024 * 1024;
// Bytes that are no image and no PDF: once a file passes the size checks, the content
// check refuses it with 400 INVALID_FILE_TYPE, so no job is ever started.
const junk = bytes => Buffer.alloc(bytes, 0x20);

// RateLimit header (draft-8): "<policy>"; r=<remaining>; t=<seconds>
const remaining = res => Number(/;\s*r=(\d+)/.exec(res.headers.get("ratelimit") || "")?.[1]);

describe("upload limits for the browser (/api/limits)", () => {
  let base;
  let close;
  let env;

  before(async () => {
    ({ base, close } = await startServer());
    env = require("../config/env");
  });

  after(async () => {
    await close?.();
    await require("../services/jobPool").getPool().close();
    delete process.env.QC_TEST_RATE_LIMITS;
  });

  it("returns the exact byte limits middleware/upload.js enforces, and nothing else", async () => {
    const res = await fetch(`${base}/api/limits`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/json/);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    const body = await res.json();
    assert.deepEqual(body, { maxFileBytes: env.maxUploadBytes, maxTotalBytes: env.maxTotalUploadBytes, maxFiles: env.MAX_UPLOAD_FILES });
    // The test server's settings (helpers.js): 5 MB per file, 12 MB per task, 20 files.
    assert.deepEqual(body, { maxFileBytes: 5 * MB, maxTotalBytes: 12 * MB, maxFiles: 20 });
  });

  it("is behind the app-wide rate limiter (600 requests per 15 minutes), like the other read-only routes", async () => {
    const res = await fetch(`${base}/api/limits`);
    assert.match(res.headers.get("ratelimit-policy") || "", /q=600; w=900/);
  });

  it("a file of exactly the per-file limit passes the size check; one byte more is refused with 413", async () => {
    const atLimit = await upload(base, "/compress-image", [{ data: junk(5 * MB), type: "image/jpeg", name: "at-limit.jpg" }]);
    assert.equal(atLimit.status, 400, "size accepted; refused only for its content");
    assert.equal(atLimit.json.error.code, "INVALID_FILE_TYPE");
    const over = await upload(base, "/compress-image", [{ data: junk(5 * MB + 1), type: "image/jpeg", name: "over.jpg" }]);
    assert.equal(over.status, 413);
    assert.equal(over.json.error.code, "LIMIT_FILE_SIZE");
    assert.deepEqual(await uploadsLeft(), []);
  });

  it("a task of exactly the total limit passes the total check; one byte more is refused with 413", async () => {
    const files = extra => [4 * MB, 4 * MB, 4 * MB + extra].map((size, i) => ({ data: junk(size), type: "application/pdf", name: `part${i}.pdf`, field: "files" }));
    const atLimit = await upload(base, "/merge", files(0));
    assert.equal(atLimit.status, 400, "total accepted; refused only for its content");
    assert.equal(atLimit.json.error.code, "INVALID_FILE_TYPE");
    const over = await upload(base, "/merge", files(1));
    assert.equal(over.status, 413);
    assert.equal(over.json.error.code, "TOTAL_TOO_LARGE");
    assert.deepEqual(await uploadsLeft(), []);
  });

  it("exactly the file-count limit passes the count check; one file more is refused", async () => {
    const files = count => Array.from({ length: count }, (_, i) => ({ data: junk(10), type: "application/pdf", name: `f${i}.pdf`, field: "files" }));
    const atLimit = await upload(base, "/merge", files(20));
    assert.equal(atLimit.status, 400);
    assert.equal(atLimit.json.error.code, "INVALID_FILE_TYPE", "count accepted; refused only for content");
    const over = await upload(base, "/merge", files(21));
    assert.equal(over.status, 400);
    assert.equal(over.json.error.code, "LIMIT_FILE_COUNT");
    assert.deepEqual(await uploadsLeft(), []);
  });

  it("a cancelled upload still counts toward the upload rate limit (60 per 15 minutes)", async () => {
    const tiny = [{ data: junk(10), type: "image/jpeg", name: "tiny.jpg" }];
    const first = await upload(base, "/compress-image", tiny);
    const before = remaining(first);
    assert.ok(Number.isInteger(before), `RateLimit header present: ${first.headers.get("ratelimit")}`);
    assert.match(first.headers.get("ratelimit-policy") || "", /q=60; w=900/, "the upload limiter's policy");

    // Start a 1 MB upload, send 64 KB of it, then drop the connection (what Cancel does).
    const url = new URL(`${base}/compress-image`);
    const boundary = "qc-cancel-test";
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`);
    await new Promise(resolve => {
      const req = http.request({
        host: url.hostname, port: url.port, path: url.pathname, method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(head.length + MB)
        }
      });
      req.on("error", () => resolve()); // expected: we destroy it
      req.write(head);
      req.write(junk(64 * 1024), () => setTimeout(() => { req.destroy(); resolve(); }, 200));
    });

    const next = await upload(base, "/compress-image", tiny);
    assert.equal(before - remaining(next), 2, "both the cancelled upload and this request were counted");
    // The partly received upload is removed (multer cleans up an aborted request).
    let left = await uploadsLeft();
    for (let i = 0; i < 20 && left.length; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      left = await uploadsLeft();
    }
    assert.deepEqual(left, [], "no partial upload left behind");
  });
});
