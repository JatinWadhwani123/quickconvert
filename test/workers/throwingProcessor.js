// Test-only job worker (P28-01 follow-up): the REAL services/worker.js, but its PDF
// processor module is replaced by one whose mergePdf throws the kind of error named
// in the payload. The error then takes the real path: worker.js catch →
// serializeError → parentPort.postMessage → JobPool → deserializeError.
const Module = require("module");
const path = require("path");

const WORKER = path.join(__dirname, "..", "..", "services", "worker.js");

function make(kind) {
  const err = new Error("processor failed");
  switch (kind) {
    case "ordinary": return Object.assign(err, { code: "E_ORDINARY", errno: -2, syscall: "open", path: "/srv/in.pdf" });
    case "symbolName": err.name = Symbol("odd"); return err;
    case "functionName": err.name = () => 1; return err;
    case "symbolMessage": err.message = Symbol("m"); return err;
    case "nullPrototype": return Object.create(null); // String() throws for it
    default: return err;
  }
}

const realLoad = Module._load;
Module._load = function throwingLoad(request, parent, isMain) {
  if (request === "./processors/pdf" && parent?.filename === WORKER) {
    return { mergePdf: async ({ kind }) => { throw make(kind); } };
  }
  return realLoad.call(this, request, parent, isMain);
};

require(WORKER);
