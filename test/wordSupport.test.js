// Phase 4 Stage 4.1: legacy Word (.doc) is accepted only where LibreOffice is
// installed. Without it (the production runtime, Stage 4.0) a .doc is refused with
// the existing 415 DOC_NOT_SUPPORTED at the upload check, before any processing:
// no job reaches the worker pool and no file is left behind. DOCX conversion and
// the API contract (status, error code, message) stay as they were.
const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { startServer, upload, uploadsLeft, fixtures, MIME } = require("./helpers");

// An OLE compound-file header: what a legacy .doc starts with.
const CFB = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(4096)]);
const DOC_MESSAGE = "Old .doc files need an engine this server does not have yet. Open the file in Word or Google Docs, save it as .docx, and try again.";

describe("legacy .doc on Word → PDF (Stage 4.1)", () => {
  let base;
  let close;
  let pool;
  let poolRuns;
  let originalRun;
  const engines = require("../utils/engines");

  before(async () => {
    ({ base, close } = await startServer());
    // Count every job handed to the worker pool: a refusal "before processing" means none.
    pool = require("../services/jobPool").getPool();
    originalRun = pool.run;
    pool.run = function countedRun(...args) {
      poolRuns.push(args[0]);
      return originalRun.apply(this, args);
    };
  });

  beforeEach(() => { poolRuns = []; });

  after(async () => {
    pool.run = originalRun;
    await close?.();
    await pool.close();
  });

  it("this machine has no LibreOffice (the production situation)", () => {
    assert.equal(engines.sofficePath(), null, "these tests assume LibreOffice is not installed");
    assert.equal(require("../utils/wordSupport").legacyDocSupported(), false);
  });

  it("a .doc upload is refused with 415 DOC_NOT_SUPPORTED before any processing", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: CFB, type: "application/msword", name: "old.doc" }]);
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, "DOC_NOT_SUPPORTED");
    assert.equal(res.json.error.message, DOC_MESSAGE);
    assert.deepEqual(poolRuns, [], "no job was started");
    assert.deepEqual(await uploadsLeft(), [], "nothing was left in the upload folder");
  });

  it("a .doc renamed to .docx is refused the same way, after the content check and before processing", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: CFB, type: MIME.docx, name: "renamed.docx" }]);
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, "DOC_NOT_SUPPORTED");
    assert.deepEqual(poolRuns, [], "no job was started");
    assert.deepEqual(await uploadsLeft(), []);
  });

  it("a wrong extension names only .docx as supported", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: Buffer.from("notes"), type: "text/plain", name: "notes.txt" }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "INVALID_EXTENSION");
    assert.equal(res.json.error.message, '"notes.txt" is not a supported Word document (.docx) file.');
    assert.deepEqual(poolRuns, []);
  });

  it("a real DOCX still converts to a valid PDF", async () => {
    const res = await upload(base, "/api/word-to-pdf", [{ data: await fixtures.docx({ image: false }), type: MIME.docx, name: "report.docx" }]);
    assert.equal(res.status, 200);
    assert.equal(res.type, MIME.pdf);
    assert.equal(res.filename, "report.pdf");
    const { PDFDocument } = require("pdf-lib");
    assert.ok((await PDFDocument.load(res.body)).getPageCount() >= 1, "the PDF opens");
    assert.deepEqual(poolRuns, ["wordToPdf"], "exactly one job was processed");
    assert.deepEqual(await uploadsLeft(), []);
  });

  it("where LibreOffice is available, a .doc passes the upload check and reaches the converter", async () => {
    // Only the main thread's lookup is overridden. The worker has its own copy of the
    // engines module, finds no LibreOffice and refuses the file itself: nothing is spawned.
    const realLookup = engines.sofficePath;
    engines.sofficePath = () => "C:/stand-in/soffice.exe";
    let res;
    try {
      res = await upload(base, "/api/word-to-pdf", [{ data: CFB, type: "application/msword", name: "old.doc" }]);
    } finally {
      engines.sofficePath = realLookup;
    }
    assert.deepEqual(poolRuns, ["wordToPdf"], "the .doc was handed to the converter");
    assert.equal(res.status, 415, "the converter's own safeguard still refuses it here");
    assert.equal(res.json.error.code, "DOC_NOT_SUPPORTED");
    assert.equal(res.json.error.message, DOC_MESSAGE);
    assert.deepEqual(await uploadsLeft(), []);
  });
});
