// Memory regression tests (Phase 2.5 R-01, R-02, R-03, R-05 and pool resilience).
//
// Every case runs in its OWN child process (test/memory/isolate.js) with a V8 heap
// cap and an RSS watchdog that kills the child above LIMIT_MB, so a regression can
// never exhaust the test runner's memory. The file goes through the production
// JobPool and worker code. Peak memory, duration and output size are reported as
// test diagnostics. Set QC_SKIP_MEMORY_TESTS=1 to skip (they take a few minutes).
require("./isolatedUploads"); // isolated uploads folder, inherited by every child below
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");

const { runIsolated } = require("./memory/isolate");
const { CASES } = require("./memory/cases");

const LIMIT_MB = 1024;      // hard ceiling for the whole child process
const BUDGET_MB = {         // allowed growth over the warmed-up baseline
  ok: 320,
  safe: 320,
  reject: 200
};
const skip = process.env.QC_SKIP_MEMORY_TESTS === "1" ? "QC_SKIP_MEMORY_TESTS=1" : false;

describe("processing memory stays bounded (isolated child, 1 GB cap)", { skip }, () => {
  for (const [name, spec] of Object.entries(CASES)) {
    it(`${spec.issue} ${name} → ${spec.expect}`, async t => {
      const r = await runIsolated(name, { limitMb: LIMIT_MB, heapMb: 512, timeoutMs: 180_000 });
      t.diagnostic(`in=${r.inputBytes}B baseline=${r.baselineMb}MB peak=${r.peakMb}MB Δ=${r.peakDeltaMb}MB t=${r.durationMs}ms ` +
        (r.ok ? `ok out=${r.outputBytes}B${r.notice ? " (notice)" : ""}` : `rejected ${r.status} ${r.code}`));

      assert.ok(!r.killed, `child exceeded ${LIMIT_MB} MB (peak ${r.peakMb} MB)`);
      assert.ok(!r.crashed, `child crashed: ${r.message}`);
      if (spec.expect === "ok") assert.equal(r.ok, true, `expected success, got ${r.status} ${r.code}: ${r.message}`);
      if (spec.expect === "reject") {
        assert.equal(r.ok, false, "expected a clean rejection");
        assert.ok(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status} ${r.code}`);
      }
      if (!r.ok) assert.ok(r.status >= 400 && r.status < 500, `failures must be clean 4xx, got ${r.status} ${r.code}`);
      assert.ok(r.peakDeltaMb <= BUDGET_MB[spec.expect], `peak growth ${r.peakDeltaMb} MB > budget ${BUDGET_MB[spec.expect]} MB`);
    });
  }
});

function poolScenario(name) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--max-old-space-size=256", path.join(__dirname, "memory", "poolChild.js"), name], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("close", code => {
      clearTimeout(timer);
      const line = out.split("\n").find(l => l.startsWith("@@RESULT "));
      if (!line) return reject(new Error(`no result (exit ${code}): ${err.slice(-800)}`));
      resolve(JSON.parse(line.slice(9)));
    });
  });
}

describe("job pool resilience (isolated child)", { skip }, () => {
  it("kills a job whose external (Buffer) memory crosses the limit, and keeps working", async t => {
    const r = await poolScenario("external");
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.outcome, "FILE_TOO_COMPLEX");
    assert.equal(r.status, 422);
    assert.ok(r.peakMb < r.limitMb + 150, `peak ${r.peakMb} MB vs limit ${r.limitMb} MB`);
    assert.equal(r.afterKill, "ok");
  });

  it("kills only the memory hog when two jobs run in parallel", async t => {
    const r = await poolScenario("two-jobs");
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.hog, "FILE_TOO_COMPLEX");
    assert.equal(r.innocent, "completed");
  });

  it("turns a V8 heap overflow into a clean 422", async t => {
    const r = await poolScenario("heap");
    t.diagnostic(JSON.stringify(r));
    assert.equal(r.outcome, "FILE_TOO_COMPLEX");
    assert.equal(r.afterKill, "ok");
  });

  it("kills a hung native child process when its job times out", async t => {
    const r = await poolScenario("hung-child");
    t.diagnostic(JSON.stringify(r));
    assert.ok(!r.crashed, `the scenario crashed: ${r.crashed}`);
    assert.equal(r.pidDirRemoved, true, `its temporary pid folder was removed${r.pidDirError ? ` (${r.pidDirError})` : ""}`);
    assert.equal(r.outcome, "PROCESSING_TIMEOUT");
    assert.ok(r.engineStarted, `the engine never reached its "running" record before the 2 s job timeout (record states seen: ${r.recordStatesSeen?.join(",") || "none"}; durationMs ${r.durationMs}), so the kill on timeout could not be checked`);
    assert.equal(r.childAlive, false);
    assert.equal(r.afterTimeout, "ok");
    assert.equal(r.engineRecordsLeft, 0, "its engine record was cleaned up once the engine was proven gone");
  });

  it("a worker that cannot load fails cleanly, then reports unavailable instead of crash-looping", async t => {
    const r = await poolScenario("broken-worker");
    t.diagnostic(JSON.stringify(r));
    assert.ok(r.outcomes.every(o => o === "500 PROCESSING_FAILED" || o === "503 PROCESSING_UNAVAILABLE"), r.outcomes.join(","));
    assert.equal(r.outcomes.at(-1), "503 PROCESSING_UNAVAILABLE");
    assert.equal(r.healthy, false);
  });
});

// Render Free (512 MB, one instance): the whole server in its own child process
// with the recommended settings and a 512 MB kill switch; uploads come from this
// process over HTTP. See test/memory/freePlan.js.
describe("Render Free profile: whole server under 512 MB", { skip }, () => {
  it("every tool, every bomb and a burst of 8 uploads stay under 512 MB with 1 worker and a queue of 3", { timeout: 900_000 }, async t => {
    const os = require("os");
    const fs = require("fs");
    const { runFreePlan } = require("./memory/freePlan");
    const dir = path.join(os.tmpdir(), "qc-free-plan-inputs");
    const r = await runFreePlan(dir);
    for (const c of r.cases) {
      t.diagnostic(`${c.name}: ${c.status} ${c.code || ""} in=${c.inputKb}KB out=${c.outputKb}KB start=${c.startMb}MB peak=${c.peakMb}MB t=${c.durationMs}ms`);
    }
    t.diagnostic(`idle=${r.idleMb}MB afterWarmup=${r.afterWarmupMb}MB burst=${JSON.stringify(r.burst)} pool=${JSON.stringify(r.pool)}`);
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.oomKilled, undefined, "the server passed 512 MB");
    for (const c of r.cases) {
      if (c.expect === "ok") assert.equal(c.status, 200, `${c.name}: ${c.code}`);
      if (c.expect === "reject") assert.ok(c.status >= 400 && c.status < 500, `${c.name}: ${c.status}`);
      assert.ok(c.status < 500 || c.code === "SERVER_BUSY", `${c.name}: ${c.status} ${c.code}
server stderr:
${r.serverStderr}`);
      // Keep at least ~100 MB under the instance size for the watchdog's sampling gap.
      assert.ok(c.peakMb < 412, `${c.name}: peak ${c.peakMb} MB`);
    }
    assert.deepEqual(r.burst.statuses, [200, 200, 200, 200, 503, 503, 503, 503], "1 running + 3 queued; the rest refused at once");
    assert.deepEqual(r.burst.codes, ["SERVER_BUSY"]);
    assert.deepEqual(r.uploadsLeft, [], "no temporary files left");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
