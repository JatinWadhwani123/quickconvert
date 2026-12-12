// Runs file-processing jobs off the main event loop.
const { parentPort } = require("worker_threads");

const { serializeError, processingFailed } = require("../utils/httpError");
const { setJobContext } = require("../utils/engines");

// Processor modules are loaded on first use, so a fresh worker (started after a
// recycle, a crash or a timeout) is cheap and only holds the libraries of the
// tools it actually ran. pdf.js and the Word renderer are large.
const MODULES = {
  image: () => require("./processors/image"),
  pdf: () => require("./processors/pdf"),
  word: () => require("./processors/word")
};
const TOOLS = {
  imagesToPdf: ["image", "imagesToPdf"],
  compressImage: ["image", "compressImage"],
  resizeImage: ["image", "resizeImage"],
  compressPdf: ["pdf", "compressPdf"],
  mergePdf: ["pdf", "mergePdf"],
  splitPdf: ["pdf", "splitPdf"],
  pdfToWord: ["pdf", "pdfToWord"],
  wordToPdf: ["word", "wordToPdf"]
};

function toolEntry(tool) {
  const entry = Object.hasOwn(TOOLS, tool) ? TOOLS[tool] : null;
  if (!entry) throw new Error(`Unknown tool: ${tool}`);
  return entry;
}

function processorFor(tool) {
  const [moduleName, name] = toolEntry(tool);
  return MODULES[moduleName]()[name];
}

parentPort.on("message", async ({ id, tool, payload }) => {
  // Native engines started for this job record which job folder they work in.
  setJobContext({ workDir: payload?.workDir });
  try {
    // An unknown tool is a caller's bug, not a load failure: it keeps its own
    // "Unknown tool" error and is not wrapped below.
    const [moduleName, name] = toolEntry(tool);
    let processor;
    try {
      processor = MODULES[moduleName]()[name];
    } catch (err) {
      // The processor (or a library it needs, e.g. sharp's native module) could not
      // be loaded: a server-side failure, reported as such (P28-01).
      throw processingFailed(err, `loadProcessor:${tool}`);
    }
    const result = await processor(payload);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: serializeError(err) });
  } finally {
    setJobContext(null);
  }
});

module.exports = { TOOLS, processorFor };
