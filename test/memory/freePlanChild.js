// Render Free simulation, server side: ONLY the web server (Express, Mongoose,
// sharp, pdf.js, the conversion worker) runs in this process, configured as
// recommended for a 512 MB instance. The parent (freePlan.js) sends real HTTP
// uploads from its own process and reads this process's peak RSS over IPC.
// A watchdog stands in for Render's out-of-memory kill: above 512 MB RSS this
// process reports and exits with code 137.
process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/never";
process.env.JWT_SECRET = "test-secret-".padEnd(48, "x");
process.env.ENABLE_REQUEST_LOGS = "false";
// The recommended Render Free settings (see PHASE_2_7_REPORT.md), unless the
// parent overrides one to compare.
const FREE = {
  JOB_CONCURRENCY: "1", JOB_QUEUE_LIMIT: "3", JOB_QUEUE_WAIT_SECONDS: "20", JOB_TIMEOUT_SECONDS: "75",
  JOB_MEMORY_LIMIT_MB: "400", MAX_UPLOAD_MB: "15", MAX_TOTAL_UPLOAD_MB: "40", MAX_UPLOAD_FILES: "20"
};
for (const [key, value] of Object.entries(FREE)) process.env[key] = process.env[`SIM_${key}`] || value;
delete process.env.JOB_HEAP_MB;

const MB = 1024 * 1024;
const RAM_MB = Number(process.env.SIM_RAM_MB || 512);
const helpers = require("../helpers");

// Inside a real cgroup (SIM_SCOPE), also track the container's unreclaimable
// memory (anon + shmem), which is what the kernel's OOM killer acts on.
const container = require("../../utils/containerMemory").createContainerMemory();
let cgroupPeak = 0;
if (container.available && process.env.SIM_SCOPE) {
  setInterval(() => { const b = container.unreclaimableBytes() || 0; if (b > cgroupPeak) cgroupPeak = b; }, 5);
}

let peak = 0;
const sample = () => {
  const rss = process.memoryUsage.rss();
  if (rss > peak) peak = rss;
  if (rss > RAM_MB * MB) {
    process.send({ oomKilled: { atMb: Math.round(rss / MB) } });
    process.exit(137);
  }
};

(async () => {
  setInterval(sample, 2);
  const { base } = await helpers.startServer();
  const env = require("../../config/env");
  const pool = require("../../services/jobPool").getPool();
  await new Promise(resolve => setTimeout(resolve, 300));
  process.send({
    ready: true,
    base,
    idleMb: Math.round(process.memoryUsage.rss() / MB),
    container: { detected: env.memoryDetection, cgroup: container.read() },
    settings: {
      concurrency: env.jobConcurrency, queueLimit: env.JOB_QUEUE_LIMIT, queueWaitSeconds: env.JOB_QUEUE_WAIT_SECONDS,
      timeoutSeconds: env.JOB_TIMEOUT_SECONDS, heapMb: env.jobHeapMb, memoryLimitMb: env.jobMemoryLimitMb,
      recycleAboveMb: env.jobRecycleAboveMb, maxUploadMb: env.MAX_UPLOAD_MB, maxTotalUploadMb: env.MAX_TOTAL_UPLOAD_MB
    }
  });
  process.on("message", async message => {
    if (message.reset) {
      global.gc?.();
      await new Promise(resolve => setTimeout(resolve, 300));
      peak = process.memoryUsage.rss();
      cgroupPeak = container.unreclaimableBytes() || 0;
      process.send({ id: message.id, rssMb: Math.round(peak / MB) });
    } else if (message.close) {
      // Graceful end (P28-01c): wait until every request has finished its cleanup,
      // report what is left in uploads/, then stop the workers and exit.
      await require("../../services/fileToolsService").settled();
      const left = helpers.uploadsNow();
      await pool.close();
      process.send({ id: message.id, uploadsLeft: left }, () => process.exit(0));
    } else if (message.peak) {
      process.send({ id: message.id, peakMb: Math.round(peak / MB), cgroupPeakMb: cgroupPeak ? Math.round(cgroupPeak / MB) : null, rssMb: Math.round(process.memoryUsage.rss() / MB), pool: pool.stats(), uploadsLeft: await helpers.uploadsLeft() });
    }
  });
})();
