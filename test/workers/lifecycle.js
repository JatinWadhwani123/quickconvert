// Test-only worker for the job-folder lifecycle tests (test/cleanup.test.js).
// It answers the real "compressPdf" tool so requests go through the real route,
// upload checks and handler; the form's `level` field picks the behaviour.
const fs = require("fs");
const path = require("path");
const { parentPort, workerData } = require("worker_threads");
const engineRecords = require("../../utils/engineRecords");

const MB = 1024 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const behaviours = {
  // Keeps writing into the job's work directory until the worker is stopped,
  // like a long conversion that is still producing output.
  async keepWriting({ workDir }) {
    const file = path.join(workDir, "partial-output.bin");
    for (let i = 0; i < 1000; i += 1) {
      fs.appendFileSync(file, Buffer.alloc(64 * 1024, i % 256));
      await sleep(20);
    }
    throw new Error("keepWriting ran to the end; the test should have stopped it");
  },

  // A large result, so a download can be interrupted part-way.
  async big({ workDir }) {
    const file = path.join(workDir, "big-result.pdf");
    const chunk = Buffer.alloc(MB, 0x25);
    const fd = fs.openSync(file, "w");
    for (let i = 0; i < 32; i += 1) fs.writeSync(fd, chunk);
    fs.closeSync(fd);
    return { path: file, filename: "big.pdf", contentType: "application/pdf" };
  },

  // Writes into the work directory, then the worker thread dies.
  async crash({ workDir }) {
    fs.writeFileSync(path.join(workDir, "before-crash.bin"), Buffer.alloc(1024));
    process.exit(1);
  },

  // A native engine record for this job, as utils/engines.js writes it, naming a
  // real process group the test controls ("engineAlive:<pgid>"), or left pending as
  // after a crash between writing the record and recording the pid ("enginePending").
  async engineAlive({ workDir, options }) {
    const entry = engineRecords.writePending(workerData.engineRecordsDir, { engine: "fake", workDir: path.basename(workDir) });
    engineRecords.markRunning(entry, Number(options.level.split(":")[1]));
    return behaviours.ok({ workDir });
  },

  async enginePending({ workDir }) {
    engineRecords.writePending(workerData.engineRecordsDir, { engine: "fake", workDir: path.basename(workDir) });
    return behaviours.ok({ workDir });
  },

  async ok({ workDir }) {
    const file = path.join(workDir, "small-result.pdf");
    fs.writeFileSync(file, "%PDF-1.4\n%%EOF\n");
    return { path: file, filename: "small.pdf", contentType: "application/pdf" };
  }
};

parentPort.on("message", async ({ id, payload }) => {
  try {
    const behaviour = behaviours[String(payload?.options?.level || "").split(":")[0]] || behaviours.ok;
    parentPort.postMessage({ id, ok: true, result: await behaviour(payload) });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: { message: err.message } });
  }
});
