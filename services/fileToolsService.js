const fs = require("fs");
const path = require("path");
const { once } = require("events");
const { pipeline } = require("stream/promises");

const { uploadRoot } = require("../middleware/upload");
const { getPool, AbortedError } = require("./jobPool");
const { processingFailed } = require("../utils/httpError");
const engineRecords = require("../utils/engineRecords");

// Options each tool accepts from the form body. Anything else is ignored.
const OPTION_KEYS = {
  imagesToPdf: ["pageSize", "orientation", "margin"],
  compressImage: ["quality", "format"],
  resizeImage: ["mode", "width", "height", "percent"],
  compressPdf: ["level"],
  mergePdf: [],
  splitPdf: ["mode", "pages", "every"],
  pdfToWord: [],
  wordToPdf: []
};

function pickOptions(tool, body = {}) {
  const options = {};
  for (const key of OPTION_KEYS[tool]) {
    const value = body[key];
    if (typeof value === "string" && value.length <= 500) options[key] = value.trim();
  }
  return options;
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function sendResult(res, result) {
  // Before anything is sent: a failure here is still a clean 500 PROCESSING_FAILED.
  const { size } = await fs.promises.stat(result.path).catch(err => { throw processingFailed(err, "statResult"); });
  res.status(200).set({
    "Content-Type": result.contentType,
    "Content-Length": String(size),
    "Content-Disposition": contentDisposition(result.filename),
    "Cache-Control": "no-store",
    "Access-Control-Expose-Headers": "Content-Disposition, X-QC-Notice, X-QC-Stats"
  });
  if (result.notice) res.set("X-QC-Notice", encodeURIComponent(result.notice));
  if (result.stats) res.set("X-QC-Stats", encodeURIComponent(JSON.stringify(result.stats)));
  const stream = fs.createReadStream(result.path);
  try {
    await pipeline(stream, res);
  } finally {
    // After a client disconnect, pipeline() destroys the read stream but its file
    // handle closes asynchronously; wait for that before anything is deleted
    // (Windows cannot remove a file or folder that is still open).
    if (!stream.closed) {
      stream.destroy();
      await once(stream, "close");
    }
  }
}

/* ------------------------------------------------------------ temp-file cleanup */

// Windows reports these while another handle (antivirus, a closing stream) still
// holds the file; they normally clear within milliseconds.
const RETRYABLE = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES", "EMFILE", "ENFILE"]);
const CLEANUP_ATTEMPTS = 5;
const CLEANUP_RETRY_MS = 100;

// Deletes a file or folder (missing is fine), retrying transient Windows errors.
// Returns null on success, or the final error.
async function removeWithRetry(target, { rm = fs.promises.rm, attempts = CLEANUP_ATTEMPTS, retryMs = CLEANUP_RETRY_MS } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return null;
    } catch (err) {
      if (attempt >= attempts || !RETRYABLE.has(err.code)) return err;
      await new Promise(resolve => setTimeout(resolve, retryMs * attempt));
    }
  }
}

// Removes a job's uploaded inputs and its work directory. Failures are logged with
// the error code and the item's own name only (never a full path), and the item is
// left for the periodic sweep (utils/fileCleanup.js).
async function cleanupJob({ files = [], workDir = null, tool, logger, rm } = {}) {
  const targets = [...files.map(file => file?.path).filter(Boolean), workDir].filter(Boolean);
  const failures = [];
  await Promise.all(targets.map(async target => {
    const err = await removeWithRetry(target, { rm });
    if (err) failures.push({ item: path.basename(target), code: err.code || err.name });
  }));
  for (const failure of failures) {
    logger?.warn?.({ tool, ...failure }, "Temporary file cleanup failed; left for the periodic sweep");
  }
  return failures;
}

/* --------------------------------------------------- in-flight request tracking */

// Every tool request is tracked until its cleanup has finished, so shutdown (and
// tests) can wait for temporary files to be gone instead of guessing with sleeps.
const inFlight = new Set();

// Paths (uploads and job folders) that a request still uses. The periodic sweep
// never deletes these. A path is released only after its request's cleanup has
// finished (or the files were deliberately kept for the sweep).
const inUse = new Map(); // path -> number of requests using it

function claimPaths(paths) {
  for (const p of paths) inUse.set(p, (inUse.get(p) || 0) + 1);
}

function releasePaths(paths) {
  for (const p of paths) {
    const count = (inUse.get(p) || 0) - 1;
    if (count > 0) inUse.set(p, count);
    else inUse.delete(p);
  }
}

function inUsePaths() {
  return new Set(inUse.keys());
}

/* ------------------------------------------- jobs held until they are proven done */

// Jobs whose files are kept beyond their request: the worker did not confirm it
// stopped in time, or a native engine of the job is not proven finished. Their
// paths stay registered as in use (the sweep never touches them) until the worker
// and engines are proven gone and cleanup has finished; if that never happens, for
// the life of the process (the folder is then kept at exit too, with its records).
// settled() does NOT wait for these.
const held = new Set();

function heldJobs() {
  return held.size;
}

// Engine records of this process that are not proven finished, for one job folder
// (or for all, without workDir). Proven-finished records are removed here.
function unfinishedEngines(workDir = null) {
  const dir = path.join(uploadRoot, engineRecords.ENGINES_DIR);
  const { records, error } = engineRecords.list(dir);
  if (error) return [{ verdict: "unknown", reason: "engine records cannot be listed" }];
  const name = workDir ? path.basename(workDir) : null;
  const open = [];
  for (const entry of records) {
    if (name && entry.record?.workDir !== name) continue;
    const status = engineRecords.engineStatus(entry.record);
    if (status.verdict === "finished") engineRecords.remove(entry.file);
    else open.push(status);
  }
  return open;
}

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });

// Keeps a job's files until its worker has exited (when `exited` is given) and its
// engines are proven finished, then cleans up and releases the paths. Engines that
// are merely alive are re-checked every second; an UNKNOWN engine (Windows, a record
// still pending, ...) cannot become provable, so the files are kept for good and the
// manual cleanup this needs is logged.
async function holdJob({ exited = null, files, workDir, tool, logger, claimed }) {
  const entry = { tool, item: workDir ? path.basename(workDir) : null };
  held.add(entry);
  if (exited) await exited;
  let reportedAlive = false;
  for (;;) {
    const open = unfinishedEngines(workDir);
    if (!open.length) break;
    const unknown = open.find(status => status.verdict === "unknown");
    if (unknown) {
      logger.error({ tool, item: entry.item, reason: unknown.reason },
        "Keeping a job folder whose native engine processes cannot be verified as finished; manual cleanup is required once no engine process uses it");
      return; // held for the life of the process: paths stay in use
    }
    if (!reportedAlive) {
      reportedAlive = true;
      logger.warn({ tool, item: entry.item }, "A native engine process of this job is still running; keeping its files until it has exited");
    }
    await sleep(1000);
  }
  try {
    await cleanupJob({ files, workDir, tool, logger });
  } finally {
    releasePaths(claimed); // only once cleanup has finished
    held.delete(entry);
  }
}

// Resolves when no tool request is still running or cleaning up. With timeoutMs it
// gives up at that deadline: { settled: false, pending } (it never blocks forever).
async function settled({ timeoutMs = null } = {}) {
  const deadline = timeoutMs === null ? null : Date.now() + timeoutMs;
  while (inFlight.size) {
    const all = Promise.allSettled([...inFlight]);
    if (deadline === null) {
      await all;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { settled: false, pending: inFlight.size };
    let timer;
    await Promise.race([all, new Promise(resolve => { timer = setTimeout(resolve, remaining); timer.unref?.(); })]);
    clearTimeout(timer);
  }
  return { settled: true, pending: 0 };
}

// Builds an Express handler: hands validated uploads to the worker pool, streams
// the result back, and always removes the inputs and the job's temp directory.
//
// Order of events:
//  * success: the result is streamed from the work directory, so it is deleted
//    right after the download has been handed to the client (and settled()
//    reports when that is done);
//  * error: everything is deleted first, then the error response is sent, so a
//    client that sees the error never sees leftover files;
//  * a worker stopped mid-job (timeout, memory kill, client abort, crash): nothing
//    is deleted until the pool confirms the worker and its native children have
//    exited. If that is not confirmed within the bounded wait, the response is sent
//    and the files are held (in use) until the worker has really exited; they are
//    never deleted while something may still be writing them;
//  * a native engine of the job not proven finished: its files are held too
//    (holdJob), whatever the outcome of the request.
function toolHandler(tool) {
  return (req, res, next) => {
    const task = handleToolRequest(tool, req, res, next);
    inFlight.add(task);
    task.finally(() => inFlight.delete(task)).catch(() => {});
    return task;
  };
}

async function handleToolRequest(tool, req, res, next) {
  const files = req.uploadedFiles || [];
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.on("close", onClose);
  // Stage 4.2b: a client that left while its upload was still being checked (before
  // this handler ran) has already closed the connection, and that "close" event will
  // not fire again. Abort now, so no job runs and nothing is written to it.
  if (res.destroyed || req.socket?.destroyed) controller.abort();

  let workDir = null;
  let failure = null;
  const claimed = files.map(file => file?.path).filter(Boolean);
  claimPaths(claimed);
  try {
    workDir = await fs.promises.mkdtemp(path.join(uploadRoot, "job-"))
      .catch(err => { throw processingFailed(err, "createJobFolder"); });
    claimPaths([workDir]);
    claimed.push(workDir);
    const result = await getPool().run(tool, {
      inputs: files.map(file => ({
        path: file.path,
        originalName: file.originalname,
        detectedMime: file.detectedMime,
        size: file.size
      })),
      options: pickOptions(tool, req.body),
      workDir
    }, { signal: controller.signal });

    await sendResult(res, result);
  } catch (err) {
    failure = err;
  } finally {
    res.off("close", onClose);
  }

  // Cleanup problems are always logged, even when request logging is off.
  const logger = req.log || console;
  const job = { files, workDir, tool, logger, claimed };
  let releaseNow = true;
  try {
    const workerStopped = failure?.workerStopped ? await failure.workerStopped : true;
    if (!workerStopped) {
      logger.error({ tool, item: workDir ? path.basename(workDir) : null },
        "Worker did not confirm it stopped; keeping its temporary files until it has exited");
      releaseNow = false;
      holdJob({ ...job, exited: failure.workerExited || new Promise(() => {}) })
        .catch(err => logger.error({ tool, code: err?.code }, "Holding a job's files failed; they stay in use"));
    } else if (workDir && unfinishedEngines(workDir).length) {
      releaseNow = false;
      holdJob(job).catch(err => logger.error({ tool, code: err?.code }, "Holding a job's files failed; they stay in use"));
    } else {
      await cleanupJob({ files, workDir, tool, logger });
    }
  } finally {
    if (releaseNow) releasePaths(claimed); // only once cleanup has finished
  }

  if (!failure) return;
  if (failure instanceof AbortedError || controller.signal.aborted) {
    req.log?.info({ tool }, "Client disconnected; job cancelled");
    return;
  }
  next(failure);
}

module.exports = {
  toolHandler,
  pickOptions,
  contentDisposition,
  cleanupJob,
  removeWithRetry,
  settled,
  inUsePaths,
  heldJobs,
  unfinishedEngines
};
