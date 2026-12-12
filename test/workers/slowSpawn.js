// Test-only job worker for test/engineStartRace.test.js (P28-06).
//
// Its job runs a harmless node stand-in through utils/engines.js run(), then
// misbehaves in a controlled way. It works with either engine architecture:
//
//  * Worker-owned engines (the original design): run() calls spawn() in THIS
//    thread. The wrapper below can act right after the real spawn() returns, i.e.
//    before the engine's pid reaches the pool (P28-06's window): "hold" blocks this
//    thread there with Atomics.wait (no CPU); "crash" ends this thread there; "mark"
//    only records (in markerFile) that this worker thread created the process.
//  * Main-thread-owned engines (the fix): run() only sends a request; the wrapper
//    never fires. The stand-in is created by the main thread.
//
// After run() was called, `afterRun` decides what this worker does next:
//   "block": hang this thread (Atomics.wait, no CPU), like a job stuck in CPU work;
//   "crash": wait until the stand-in has written its pid file, then end this thread;
//   "await": await the engine normally and return its output or error fields.
//
// utils/engines.js takes `spawn` from child_process when it is loaded, so the
// wrapper is installed before that module is required. Only the next spawn of a
// node stand-in is affected; taskkill and every other spawn pass straight through.
const { parentPort } = require("worker_threads");
const fs = require("fs");
const childProcess = require("child_process");

let inSpawn = null; // { action: "hold" | "crash" | "mark", holdMs, markerFile } for the next stand-in spawn

const realSpawn = childProcess.spawn;
childProcess.spawn = function heldSpawn(file, args, options) {
  const child = realSpawn.call(this, file, args, options);
  if (inSpawn && file === process.execPath) {
    const { action, holdMs, markerFile } = inSpawn;
    inSpawn = null;
    fs.writeFileSync(markerFile, JSON.stringify({ pid: child.pid ?? null, at: Date.now(), action }));
    if (action === "crash") process.exit(7);
    if (action === "hold") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
  }
  return child;
};

const engines = require("../../utils/engines");

const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A harmless stand-in for a native engine: writes its own pid, then a heartbeat
// counter every 100 ms; optionally prints `text` to stdout and `errText` to stderr;
// exits with `exitCode` after lifeMs (always: it is also the safety net).
const STAND_IN = [
  "const fs = require('fs');",
  "const [pidFile, beatFile, lifeMs, text, errText, exitCode] = process.argv.slice(1);",
  "fs.writeFileSync(pidFile, String(process.pid));",
  "if (text) process.stdout.write(text);",
  "if (errText) process.stderr.write(errText);",
  "let n = 0;",
  "setInterval(() => { try { fs.writeFileSync(beatFile, String(++n)); } catch {} }, 100);",
  "setTimeout(() => process.exit(Number(exitCode) || 0), Number(lifeMs));"
].join(" ");

function startStandIn({ pidFile, beatFile, lifeMs = 60_000, text = "", errText = "", exitCode = 0 }) {
  return engines.run(process.execPath, ["-e", STAND_IN, pidFile, beatFile, String(lifeMs), text, errText, String(exitCode)], { timeoutMs: 600_000 });
}

const tools = {
  echo: payload => ({ echo: payload }),

  runEngine: async payload => {
    const { inSpawnAction = null, holdMs = 6000, markerFile, afterRun = "block", blockMs = 60_000, pidFile } = payload;
    inSpawn = inSpawnAction ? { action: inSpawnAction, holdMs, markerFile } : null;
    const running = startStandIn(payload);
    inSpawn = null;
    if (afterRun === "await") {
      try {
        const { stdout, stderr } = await running;
        return { stdout, stderr };
      } catch (err) {
        return { error: { message: err.message, code: err.code ?? null, timedOut: err.timedOut ?? null, stderr: err.stderr ?? null } };
      }
    }
    running.catch(() => {});
    if (afterRun === "crash") {
      for (let i = 0; i < 300 && !fs.existsSync(pidFile); i += 1) block(50); // the engine is running
      process.exit(7);
    }
    block(blockMs);
    return {};
  },

  // Waits (blocked, no CPU) until the test releases it through `gate` [0], then asks
  // for an engine and reports through gate [1] that the request was made. The test
  // releases it only after the pool has already replaced this worker.
  requestWhenReleased: async ({ gate, markerFile, ...payload }) => {
    const flags = new Int32Array(gate);
    Atomics.wait(flags, 0, 0, 30_000);
    inSpawn = { action: "mark", holdMs: 0, markerFile };
    startStandIn(payload).catch(() => {});
    inSpawn = null;
    Atomics.store(flags, 1, 1);
    Atomics.notify(flags, 1);
    block(60_000);
    return {};
  }
};

parentPort.on("message", async ({ id, tool, payload }) => {
  try {
    parentPort.postMessage({ id, ok: true, result: await tools[tool](payload || {}) });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: { message: err.message } });
  }
});
