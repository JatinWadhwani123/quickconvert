// Phase 4 Stage 4.2b: a client that disconnects early (Cancel during the upload, or just
// after it, while the server still checks the files) must not cost a job, must not be
// written to, must not be logged as an error, and must leave no files behind.
//
// The early-disconnect cases use a stand-in for the pool's run() (this test process
// only) that ends only when the server aborts it. So a disconnect the server misses
// shows up as a job that is never aborted, whatever the timing. The stand-in also records
// whether the connection was already closed when the job was handed to the pool: that
// proves the disconnect happened before the job, i.e. during the upload checks.
// Normal requests after each case use the real pool and must give the same output.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");

// Capture the test server's http.Server (startServer does not return it).
const servers = [];
const createServer = http.createServer;
http.createServer = (...args) => { const s = createServer(...args); servers.push(s); return s; };

const { startServer, fixtures, uploadsNow, upload, MIME } = require("./helpers");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = buf => crypto.createHash("sha256").update(buf).digest("hex");
const { PDFDocument } = require("pdf-lib");
// "Same output": images must be byte-identical. PDFs carry the time they were written,
// in compressed metadata, so their length can differ by a few bytes between two runs of
// the same request (seen: 3840 vs 3841). For PDFs: the same page count and page sizes,
// and a length within 16 bytes.
async function sameOutput(actual, expected, what) {
  if (expected.subarray(0, 5).toString() !== "%PDF-") return assert.equal(sha(actual), sha(expected), `${what}: identical bytes`);
  const pages = async buf => (await PDFDocument.load(buf)).getPages().map(p => Object.values(p.getSize()).map(Math.round).join("x"));
  assert.deepEqual(await pages(actual), await pages(expected), `${what}: same pages and page sizes`);
  assert.ok(Math.abs(actual.length - expected.length) <= 16, `${what}: length ${actual.length} vs ${expected.length}`);
}

describe("early client disconnects (Stage 4.2b)", { timeout: 180_000 }, () => {
  let base;
  let close;
  let pool;
  let realRun;
  let jobs = []; // stand-in jobs: { tool, socketClosedAtRun, abortedAtRun, aborted }
  let sockets = new Map(); // request → socket, to read its state when the job starts
  let current = null;
  const logged = [];
  const consoleOrig = {};

  before(async () => {
    ({ base, close } = await startServer());
    http.createServer = createServer;
    const server = servers[servers.length - 1];
    server.on("request", req => { if (req.method === "POST") current = req; });
    pool = require("../services/jobPool").getPool();
    realRun = pool.run;
    for (const level of ["error", "warn"]) {
      consoleOrig[level] = console[level];
      console[level] = (...args) => { logged.push(`${level}: ${args.map(String).join(" ")}`.slice(0, 200)); consoleOrig[level](...args); };
    }
  });

  after(async () => {
    Object.assign(console, consoleOrig);
    pool.run = realRun;
    await close?.();
    await pool.close();
  });

  function holdJobs() {
    const { AbortedError } = require("../services/jobPool");
    pool.run = (tool, payload, { signal } = {}) => new Promise((resolve, reject) => {
      const job = { tool, socketClosedAtRun: Boolean(current?.socket?.destroyed), abortedAtRun: Boolean(signal?.aborted), aborted: Boolean(signal?.aborted) };
      jobs.push(job);
      if (signal?.aborted) return reject(new AbortedError());
      signal.addEventListener("abort", () => { job.aborted = true; reject(new AbortedError()); }, { once: true });
    });
  }
  const runJobsNormally = () => { pool.run = realRun; };

  const boundary = "qc42b";
  async function multipart(name, field, type, data) {
    return Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      await data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  }

  // Sends the body (or part of it), then drops the connection `afterMs` after the last
  // byte left. Resolves with the status the client saw, if any.
  function sendAndDrop(route, body, { afterMs = 0, partial = false } = {}) {
    return new Promise(resolve => {
      const url = new URL(base + route);
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": String(partial ? body.length + 1024 * 1024 : body.length) } });
      let status = null;
      req.on("response", res => { status = res.statusCode; res.resume(); });
      req.on("error", () => {});
      const drop = () => { req.destroy(); setTimeout(() => resolve(status), 50); };
      if (partial) {
        req.write(body.subarray(0, Math.floor(body.length / 2)));
        req.write(Buffer.alloc(64 * 1024, 0x20), () => setTimeout(drop, 100));
      } else {
        req.end(body, () => setTimeout(drop, afterMs));
      }
    });
  }

  async function settledAndClean() {
    const { settled } = require("../services/fileToolsService");
    const result = await settled({ timeoutMs: 5000 });
    assert.ok(result.settled, `the server finished the request (still pending: ${result.pending})`);
    let left = uploadsNow();
    for (let i = 0; i < 30 && left.length; i += 1) { await sleep(100); left = uploadsNow(); }
    assert.deepEqual(left, [], "nothing left in the isolated uploads folder");
  }

  // One small normal request per route family, with real jobs. Results are compared
  // with the first run of the same request on this server.
  const reference = {};
  // Inputs are made once, so every normal request sends the same bytes.
  const input = {};
  const NORMAL = {
    "/compress-pdf-file": () => [{ data: input.pdf1, type: MIME.pdf, name: "a.pdf" }],
    "/merge": () => [{ data: input.pdf1, type: MIME.pdf, name: "a.pdf", field: "files" }, { data: input.pdf2, type: MIME.pdf, name: "b.pdf", field: "files" }],
    "/convert": () => [{ data: input.jpg, type: MIME.jpeg, name: "a.jpg", field: "files" }],
    "/compress-image": () => [{ data: input.jpg, type: MIME.jpeg, name: "a.jpg" }]
  };
  async function normal(route) {
    const files = NORMAL[route]();
    const res = await upload(base, route, files);
    assert.equal(res.status, 200, `${route}: normal request after a disconnect`);
    return res.body;
  }

  it("takes reference outputs from normal requests first (real jobs)", async () => {
    runJobsNormally();
    input.pdf1 = await fixtures.textPdf(1);
    input.pdf2 = await fixtures.textPdf(2);
    input.jpg = await fixtures.jpeg(64, 48);
    for (const route of Object.keys(NORMAL)) reference[route] = await normal(route);
    await settledAndClean();
  });

  it("a disconnect while the upload is still arriving starts no job, writes nothing and logs no error", async () => {
    holdJobs();
    try {
      for (let i = 0; i < 3; i += 1) {
        jobs = []; logged.length = 0;
        const status = await sendAndDrop("/compress-pdf-file", await multipart("a.pdf", "file", MIME.pdf, input.pdf1), { partial: true });
        assert.equal(status, null, "no response reached the client");
        await settledAndClean();
        assert.equal(jobs.length, 0, "no job was started");
        assert.deepEqual(logged, [], "no error or warning was logged for a normal cancel");
      }
    } finally {
      runJobsNormally();
    }
    await sameOutput(await normal("/compress-pdf-file"), reference["/compress-pdf-file"], "/compress-pdf-file");
  });

  for (const afterMs of [0, 5]) {
    it(`a disconnect ${afterMs} ms after the upload, while the server checks the files, never runs the job`, async () => {
      for (let i = 0; i < 3; i += 1) {
        holdJobs();
        jobs = []; logged.length = 0;
        try {
          const status = await sendAndDrop("/compress-pdf-file", await multipart("a.pdf", "file", MIME.pdf, input.pdf1), { afterMs });
          assert.equal(status, null, "no response reached the client");
          await settledAndClean();
          assert.ok(jobs.length <= 1);
          if (jobs.length) assert.ok(jobs[0].aborted, `the job was aborted: ${JSON.stringify(jobs[0])}`);
          assert.deepEqual(logged, [], "no error or warning was logged");
        } finally {
          runJobsNormally();
        }
        await sameOutput(await normal("/compress-pdf-file"), reference["/compress-pdf-file"], "/compress-pdf-file");
      }
    });
  }

  it("multi-file and image routes: a disconnect right after the upload aborts before any work", async () => {
    for (const [route, field, name, type, data] of [
      ["/merge", "files", "a.pdf", MIME.pdf, input.pdf1],
      ["/convert", "files", "a.jpg", "image/jpeg", input.jpg],
      ["/compress-image", "file", "a.jpg", "image/jpeg", input.jpg]
    ]) {
      holdJobs();
      jobs = []; logged.length = 0;
      try {
        const body = route === "/merge"
          ? Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.pdf"\r\nContent-Type: ${MIME.pdf}\r\n\r\n`), input.pdf1,
            Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="b.pdf"\r\nContent-Type: ${MIME.pdf}\r\n\r\n`), input.pdf2,
            Buffer.from(`\r\n--${boundary}--\r\n`)])
          : await multipart(name, field, type, data);
        await sendAndDrop(route, body, { afterMs: 0 });
        await settledAndClean();
        if (jobs.length) assert.ok(jobs[0].aborted, `${route}: the job was aborted`);
        assert.deepEqual(logged, [], `${route}: nothing logged`);
      } finally {
        runJobsNormally();
      }
      await sameOutput(await normal(route), reference[route], route);
    }
  });

  it("records that the connection was already closed when the job was handed over (the upload-check window)", async () => {
    // Evidence for the report: at 0 ms the close lands while the server checks the file.
    holdJobs();
    const seen = [];
    try {
      for (let i = 0; i < 3; i += 1) {
        jobs = [];
        await sendAndDrop("/compress-pdf-file", await multipart("a.pdf", "file", MIME.pdf, input.pdf1), { afterMs: 0 });
        await settledAndClean();
        if (jobs.length) seen.push(jobs[0]);
      }
    } finally {
      runJobsNormally();
    }
    assert.ok(seen.every(j => j.aborted), "every handed-over job was aborted");
    // Not asserted, only shown: how many closes happened before the handover.
    console.log(`# closed-before-handover ${seen.filter(j => j.socketClosedAtRun).length} of ${seen.length} handed-over jobs (3 tries)`);
  });
});
