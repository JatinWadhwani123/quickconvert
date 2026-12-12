// Render Free simulation, client side. Starts freePlanChild.js (the server alone,
// 512 MB watchdog), sends every case over HTTP from THIS process and records the
// server's peak RSS, status, duration and output size per request, then a burst
// of 8 parallel uploads against the 1-worker / 3-queue limits.
//   node test/memory/freePlan.js <inputDir> [case,...]   → prints "@@RESULT {json}"
const path = require("path");
const { fork, spawn, spawnSync } = require("child_process");

const helpers = require("../helpers");
const plan = require("./freePlanCases");

async function runFreePlan(dir, names = plan.NAMES, overrides = {}) {
  const built = spawnSync(process.execPath, [path.join(__dirname, "freePlanCases.js"), dir, names.join(",")], { stdio: "inherit" });
  if (built.status !== 0) throw new Error("Could not build the inputs");

  const env = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) env[`SIM_${key}`] = String(value);
  // SIM_SCOPE (Linux with systemd), e.g. "MemoryMax=512M,MemorySwapMax=0,CPUQuota=10%":
  // runs ONLY the server inside a real cgroup with those limits, so the kernel
  // enforces the memory cap (OOM kill) and the CPU quota like a container host.
  const childArgs = ["--expose-gc", path.join(__dirname, "freePlanChild.js")];
  const child = process.env.SIM_SCOPE
    ? spawn("systemd-run", ["--scope", "--quiet", "--collect", ...process.env.SIM_SCOPE.split(",").flatMap(p => ["-p", p]), process.execPath, ...childArgs], { env, stdio: ["ignore", "ignore", "pipe", "ipc"] })
    : fork(childArgs[1], [], { execArgv: [childArgs[0]], env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; if (process.env.SIM_DEBUG) process.stderr.write(data); });

  const result = { cases: [] };
  let seq = 0;
  const waiters = new Map();
  let ready;
  const readyPromise = new Promise(resolve => { ready = resolve; });
  const exited = new Promise(resolve => child.once("exit", (code, signal) => {
    if (signal === "SIGKILL" && !result.done) result.killedByKernel = { during: result.current };
    resolve(code ?? signal);
  }));
  child.on("message", message => {
    if (message.ready) return ready(message);
    if (message.oomKilled) result.oomKilled = { ...message.oomKilled, during: result.current };
    const waiter = waiters.get(message.id);
    if (waiter) { waiters.delete(message.id); waiter(message); }
  });
  const ask = body => new Promise((resolve, reject) => {
    const id = ++seq;
    waiters.set(id, resolve);
    child.send({ id, ...body });
    exited.then(code => reject(new Error(`server exited (${code})`)));
  });

  try {
    const info = await Promise.race([readyPromise, exited.then(code => { throw new Error(`server did not start (${code}): ${stderr.slice(-800)}`); })]);
    result.settings = info.settings;
    result.container = info.container;
    result.idleMb = info.idleMb;
    const fs = require("fs");
    const warmPdf = fs.readFileSync(path.join(dir, "warm-pdf.bin"));
    await plan_send(info.base, { route: "/compress-pdf-file", mime: plan.MIME.PDF, name: "w.pdf" }, warmPdf);
    await plan_send(info.base, { route: "/api/word-to-pdf", mime: plan.MIME.DOCX, name: "w.docx" }, fs.readFileSync(path.join(dir, "warm-docx.bin")));
    await plan_send(info.base, { route: "/api/pdf-to-word", mime: plan.MIME.PDF, name: "w.pdf" }, warmPdf);
    result.afterWarmupMb = (await ask({ reset: true })).rssMb;

    for (const name of names) {
      const spec = plan.specFor(name);
      const input = plan.load(dir, name);
      const start = (await ask({ reset: true })).rssMb;
      result.current = name;
      const started = Date.now();
      const res = await plan_send(info.base, spec, input);
      const after = await ask({ peak: true });
      const inputBytes = (Array.isArray(input) ? input : [input]).reduce((sum, b) => sum + b.length, 0);
      result.cases.push({
        name, expect: spec.expect, status: res.status, code: res.json?.error?.code || null,
        inputKb: Math.round(inputBytes / 1024), outputKb: res.status === 200 ? Math.round(res.body.length / 1024) : 0,
        startMb: start, peakMb: after.peakMb, cgroupPeakMb: after.cgroupPeakMb ?? null, durationMs: Date.now() - started
      });
    }
    result.current = "burst";
    const burstInput = fs.readFileSync(path.join(dir, "burst.bin"));
    await ask({ reset: true });
    const started = Date.now();
    const burst = await Promise.all(Array.from({ length: 8 }, () => plan_send(info.base, { route: "/compress-pdf-file", mime: plan.MIME.PDF, name: "b.pdf" }, burstInput)));
    const after = await ask({ peak: true });
    result.burstCgroupPeakMb = after.cgroupPeakMb ?? null;
    result.burst = { statuses: burst.map(r => r.status).sort(), codes: [...new Set(burst.map(r => r.json?.error?.code).filter(Boolean))], retryAfter: [...new Set(burst.map(r => r.headers.get("retry-after")).filter(Boolean))], peakMb: after.peakMb, durationMs: Date.now() - started };
    result.current = null;
    result.pool = after.pool;
    result.uploadsLeft = after.uploadsLeft;
    result.done = true;
  } catch (err) {
    result.error = result.oomKilled ? `out of memory (${result.oomKilled.atMb} MB) during ${result.oomKilled.during}`
      : result.killedByKernel ? `killed by the kernel (cgroup OOM) during ${result.killedByKernel.during}` : err.message;
  } finally {
    // Graceful close first, so the final uploads/ check happens after the last
    // request's cleanup (P28-01c); kill only if the child does not answer.
    if (child.connected && !result.oomKilled && !result.killedByKernel) {
      const closed = await Promise.race([
        ask({ close: true }).catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), 15_000))
      ]);
      if (closed) result.uploadsLeft = closed.uploadsLeft;
      else result.closeTimedOut = true;
    }
    child.kill();
  }
  // Last server errors (stack traces of unexpected 500s), for diagnosing failures.
  result.serverStderr = stderr.slice(-4000);
  return result;
}

function plan_send(base, spec, buffers) {
  const list = Array.isArray(buffers) ? buffers : [buffers];
  return helpers.upload(base, spec.route, list.map((data, i) => ({ data, name: list.length > 1 ? `${i}-${spec.name}` : spec.name, type: spec.mime })), spec.fields || {}, { field: spec.field || "file" });
}

module.exports = { runFreePlan };

if (require.main === module) {
  const [dir, only] = process.argv.slice(2);
  runFreePlan(dir, only ? only.split(",") : plan.NAMES).then(result => {
    process.stdout.write(`@@RESULT ${JSON.stringify(result)}\n`);
    process.exit(0);
  });
}
