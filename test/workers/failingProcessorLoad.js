// Test-only job worker (P28-01): the REAL services/worker.js, but loading the image
// processor fails the way a native module that cannot be loaded does (sharp's
// libvips binary: ERR_DLOPEN_FAILED, with the module's local path in the message).
// Every other module, and every other tool, loads normally.
const Module = require("module");
const path = require("path");

const APP_ROOT = path.join(__dirname, "..", "..");
const realLoad = Module._load;
Module._load = function failingLoad(request, parent, isMain) {
  if (request === "./processors/image" && parent?.filename === path.join(APP_ROOT, "services", "worker.js")) {
    const binary = path.join(APP_ROOT, "node_modules", "@img", "sharp-win32-x64", "lib", "sharp-win32-x64.node");
    throw Object.assign(new Error(`Could not load the "sharp" module using the ${process.platform}-x64 runtime\nERR_DLOPEN_FAILED: ${binary}: The specified module could not be found.`), {
      code: "ERR_DLOPEN_FAILED"
    });
  }
  return realLoad.call(this, request, parent, isMain);
};

require("../../services/worker");
