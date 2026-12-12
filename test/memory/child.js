// Child process for one memory case. Runs the job through the production JobPool
// (a real worker thread) while this main thread samples RSS every few ms and kills
// the whole process if it crosses the limit. Prints one "@@RESULT {json}" line.
//   node --expose-gc test/memory/child.js <case> <limitMb>
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never";
process.env.JWT_SECRET = "test-secret-".padEnd(48, "x");
process.env.ENABLE_REQUEST_LOGS = "false";
require("../isolatedUploads"); // inherited from memory.test.js, or its own when run alone

const fs = require("fs");
const os = require("os");
const path = require("path");

const { CASES, WARMUP } = require("./cases");
const { write } = require("./fixtures");

const [caseName, limitArg] = process.argv.slice(2);
const LIMIT_MB = Number(limitArg) || 1024;
const MB = 1024 * 1024;
const rss = () => process.memoryUsage.rss();

function report(result) {
  process.stdout.write(`@@RESULT ${JSON.stringify(result)}\n`);
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    global.gc?.();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function main() {
  const spec = CASES[caseName];
  if (!spec) throw new Error(`Unknown case ${caseName}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qc-mem-"));
  const { JobPool } = require("../../services/jobPool");
  const env = require("../../config/env");
  const pool = new JobPool({ size: 1, queueLimit: 5, timeoutMs: env.jobTimeoutMs, logger: { warn() {}, error() {}, info() {} } });

  const makeInput = (file, name, mime) => ({ path: file, originalName: name, detectedMime: mime, size: fs.statSync(file).size });
  const runJob = async (tool, input, options) => {
    const workDir = fs.mkdtempSync(path.join(dir, "job-"));
    return pool.run(tool, { inputs: [input], options: options || {}, workDir });
  };

  try {
    const inputFile = write(dir, spec.name, await spec.build());
    const inputBytes = fs.statSync(inputFile).size;

    const warm = WARMUP[spec.tool];
    const warmFile = write(dir, `warm-${warm.name}`, await warm.build());
    await runJob(spec.tool, makeInput(warmFile, warm.name, warm.mime), warm.options);

    await settle();
    const baseline = rss();
    let peak = baseline;
    const sampler = setInterval(() => {
      const now = rss();
      if (now > peak) peak = now;
      if (now > LIMIT_MB * MB) {
        report({ case: caseName, killed: true, limitMb: LIMIT_MB, baselineMb: Math.round(baseline / MB), peakMb: Math.round(now / MB), inputBytes });
        process.exit(3);
      }
    }, 2);

    const started = process.hrtime.bigint();
    let outcome;
    try {
      const result = await runJob(spec.tool, makeInput(inputFile, spec.name, spec.mime), spec.options);
      outcome = { ok: true, outputBytes: fs.statSync(result.path).size, notice: result.notice || null, stats: result.stats || null };
    } catch (err) {
      outcome = { ok: false, status: err.status || 500, code: err.code || err.name, message: err.message };
    }
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    clearInterval(sampler);
    peak = Math.max(peak, rss());

    report({
      case: caseName,
      issue: spec.issue,
      expect: spec.expect,
      killed: false,
      limitMb: LIMIT_MB,
      inputBytes,
      baselineMb: Math.round(baseline / MB),
      peakMb: Math.round(peak / MB),
      peakDeltaMb: Math.round((peak - baseline) / MB),
      durationMs: Math.round(durationMs),
      ...outcome
    });
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), err => {
  report({ case: caseName, crashed: true, message: String(err?.stack || err) });
  process.exit(1);
});
