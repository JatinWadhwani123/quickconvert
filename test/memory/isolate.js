// Runs one memory case in a separate Node process with a hard RSS ceiling
// (enforced by the child's watchdog) and a V8 heap cap, then returns its report.
const path = require("path");
const { spawn } = require("child_process");

const CHILD = path.join(__dirname, "child.js");

function runIsolated(caseName, { limitMb = 1024, heapMb = 512, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "--expose-gc", `--max-old-space-size=${heapMb}`, CHILD, caseName, String(limitMb)
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);

    child.on("close", code => {
      clearTimeout(timer);
      const line = stdout.split("\n").reverse().find(l => l.startsWith("@@RESULT "));
      if (!line) return reject(new Error(`No result from ${caseName} (exit ${code}): ${stderr.slice(-1500)}`));
      resolve({ ...JSON.parse(line.slice(9)), exitCode: code });
    });
    child.on("error", reject);
  });
}

module.exports = { runIsolated };

// CLI: node test/memory/isolate.js [case|all] [limitMb]
if (require.main === module) {
  const { CASES } = require("./cases");
  const [which = "all", limit = "1536"] = process.argv.slice(2);
  const names = which === "all" ? Object.keys(CASES) : which.split(",");
  (async () => {
    for (const name of names) {
      try {
        const r = await runIsolated(name, { limitMb: Number(limit) });
        const outcome = r.killed ? `KILLED at ${r.peakMb} MB (limit ${r.limitMb})`
          : r.crashed ? `CRASH ${r.message.split("\n")[0]}`
          : r.ok ? `ok out=${r.outputBytes}B${r.notice ? " notice" : ""}` : `rejected ${r.status} ${r.code}`;
        console.log(`${name.padEnd(36)} in=${String(r.inputBytes).padStart(9)}B base=${r.baselineMb}MB peak=${r.peakMb}MB Δ=${r.peakDeltaMb ?? "?"}MB t=${r.durationMs ?? "?"}ms  ${outcome}`);
      } catch (err) {
        console.log(`${name.padEnd(36)} ERROR ${err.message.slice(0, 300)}`);
      }
    }
  })();
}
