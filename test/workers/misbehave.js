// Test-only worker for JobPool resilience tests. Each "tool" misbehaves on purpose.
const { parentPort } = require("worker_threads");

const MB = 1024 * 1024;
const held = [];

const tools = {
  echo: async payload => ({ echo: payload }),

  // A slow but well-behaved job; reports which worker thread ran it.
  sleep: async ({ ms = 100 }) => {
    await new Promise(resolve => setTimeout(resolve, ms));
    return { threadId: require("worker_threads").threadId };
  },

  // Grows Buffer (external, non-V8-heap) memory in steps, like a decompression
  // bomb would. Hard-stops at `maxMb` so a broken watchdog cannot run away.
  growExternal: async ({ stepMb = 32, maxMb = 1400, delayMs = 10 }) => {
    for (let total = 0; total < maxMb; total += stepMb) {
      held.push(Buffer.alloc(stepMb * MB, 1));
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return { reachedMb: maxMb };
  },

  // Grows the V8 heap until resourceLimits stops the worker.
  growHeap: async () => {
    const junk = [];
    for (;;) {
      junk.push(new Array(1e5).fill({ a: Math.random() }));
      if (junk.length % 50 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  },

  // Starts a native child process that never exits (like a hung Ghostscript).
  // The child writes its pid to `pidFile` so the test can check it was killed.
  spawnForever: async ({ pidFile }) => {
    const engines = require("../../utils/engines");
    const script = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
    await engines.run(process.execPath, ["-e", script, pidFile], { timeoutMs: 600_000 });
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
