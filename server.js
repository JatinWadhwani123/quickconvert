const mongoose = require("mongoose");
const { createContainerMemory } = require("./utils/containerMemory");
const pino = require("pino");

const env = require("./config/env");
const { createApp } = require("./app");
const { getPool } = require("./services/jobPool");
const { settled: toolCleanupSettled, heldJobs, unfinishedEngines } = require("./services/fileToolsService");
const { cleanupAtBoot, startUploadCleanupJob } = require("./utils/fileCleanup");
const { runIndexCheck, STATUS: INDEX_STATUS } = require("./utils/indexCheck");
const { getAlerts, indexFindingNames, installCrashHandlers } = require("./utils/alerts");
const { createDbWatch } = require("./utils/dbWatch");

const logger = pino({ level: process.env.LOG_LEVEL || "info" });
// Stage 8.2: alert emails for real faults (off unless ALERT_EMAIL is set on the host).
const alerts = getAlerts(logger);
const dbWatch = createDbWatch({
  connection: mongoose.connection,
  onDown: ({ downForMs }) => {
    logger.error({ downForSeconds: Math.round(downForMs / 1000) }, "MongoDB unreachable");
    alerts.alert("DATABASE_UNREACHABLE", { details: [`unreachable for ${Math.round(downForMs / 1000)} s`] });
  }
});
const SHUTDOWN_GRACE_MS = 25_000;

// Connect in the background with retries. File tools work without the database;
// account routes answer 503 until it is reachable.
async function connectWithRetry(attempt = 1) {
  mongoose.set("strictQuery", true);
  try {
    await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
    logger.info("MongoDB connected");
    dbWatch.up();
    // Once per start: compare the live indexes with the models (read-only, cached for
    // /health/ready). See utils/indexCheck.js for the 2026-12-14 incident behind it.
    runIndexCheck({ logger }).then(result => {
      // Stage 8.2: names only the collection and index (no documents, no key values).
      if (result?.status === INDEX_STATUS.MISMATCH) alerts.alert("INDEX_MISMATCH", { details: indexFindingNames(result.findings) });
    }).catch(() => {});
  } catch (err) {
    dbWatch.down();
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    logger.error({ err: { name: err.name, message: err.message }, attempt, retryInMs: delay }, "MongoDB connection failed");
    if (!shuttingDown) setTimeout(() => connectWithRetry(attempt + 1), delay).unref();
  }
}

let shuttingDown = false;

async function start() {
  const app = createApp({ logger, alerts });
  mongoose.connection.on("disconnected", () => { if (!shuttingDown) dbWatch.down(); });
  mongoose.connection.on("reconnected", () => dbWatch.up());
  mongoose.connection.on("connected", () => dbWatch.up());
  // Removes folders of QuickConvert processes that are proven dead (crash, forced
  // exit); never another live process's files (utils/uploadOwner.js).
  await cleanupAtBoot(logger).catch(err => logger.warn({ err }, "Startup upload cleanup failed"));
  const cleanupTask = startUploadCleanupJob(logger);

  const server = app.listen(env.PORT, () => {
    logger.info(`QuickConvert running on port ${env.PORT}`);
    logger.info({ alerts: alerts.enabled ? "on" : "off" }, "Alert emails"); // never the address
    // ALERT_TEST=1 on the host: one test email at this start; then remove the setting.
    if (env.ALERT_TEST === "1") alerts.alert("TEST");
  });
  // Lets the operator confirm on the real host what memory limit Node detected
  // and which processing limits are in force (no secrets in here).
  const container = createContainerMemory().read();
  const toMb = bytes => (bytes ? Math.round(bytes / 1024 / 1024) : null);
  logger.info({
    memory: {
      ...env.memoryDetection,
      // Raw cgroup figures (Linux): what the host's OOM killer actually counts.
      cgroup: container ? { version: container.version, limitMb: toMb(container.limitBytes), chargedMb: toMb(container.currentBytes), unreclaimableMb: toMb(container.unreclaimableBytes) } : null,
      processRssMb: toMb(process.memoryUsage.rss()),
      // What the job watchdog compares with JOB_MEMORY_LIMIT_MB: "cgroup" (the
      // container's unreclaimable memory, Linux with a memory limit) or "rss".
      watchdogMeasures: getPool().memorySource,
      glibcTuning: { MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || null, MALLOC_MMAP_THRESHOLD_: process.env.MALLOC_MMAP_THRESHOLD_ || null, MALLOC_TRIM_THRESHOLD_: process.env.MALLOC_TRIM_THRESHOLD_ || null },
      launchedByNpm: Boolean(process.env.npm_lifecycle_event)
    },
    jobs: {
      concurrency: env.jobConcurrency,
      queueLimit: env.JOB_QUEUE_LIMIT,
      queueWaitSeconds: env.JOB_QUEUE_WAIT_SECONDS,
      timeoutSeconds: env.JOB_TIMEOUT_SECONDS,
      heapMb: env.jobHeapMb,
      memoryLimitMb: env.jobMemoryLimitMb,
      recycleAboveMb: env.jobRecycleAboveMb
    },
    uploads: { maxFileMb: env.MAX_UPLOAD_MB, maxTotalMb: env.MAX_TOTAL_UPLOAD_MB, maxFiles: env.MAX_UPLOAD_FILES }
  }, "Resource limits");
  if (env.isProduction && process.platform === "linux" && !(process.env.MALLOC_ARENA_MAX && process.env.MALLOC_MMAP_THRESHOLD_)) {
    logger.warn("MALLOC_ARENA_MAX / MALLOC_MMAP_THRESHOLD_ are not set: on Linux, memory freed after large jobs may stay in the process (see PHASE_2_8_REPORT.md).");
  }
  if (env.isProduction && process.env.npm_lifecycle_event) {
    logger.warn("Started through npm: the npm process stays resident and uses memory outside Node's own. Use `node server.js` as the start command.");
  }
  if (container?.limitBytes && env.jobMemoryLimitMb * 1024 * 1024 > container.limitBytes * 0.85) {
    logger.warn({ limitMb: toMb(container.limitBytes), jobMemoryLimitMb: env.jobMemoryLimitMb }, "JOB_MEMORY_LIMIT_MB leaves less than 15% of the container's memory as headroom.");
  }
  if (env.isProduction && !env.JOB_MEMORY_LIMIT_MB) {
    logger.warn("JOB_MEMORY_LIMIT_MB is not set; using the default. Set it to about 80% of the instance's RAM.");
  }
  // Slightly above Cloudflare's 100 s proxy timeout so the proxy, not Node, decides.
  server.requestTimeout = 120_000;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 61_000;

  connectWithRetry();

  async function shutdown(signal, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down: finishing in-flight requests");

    const deadline = Date.now() + SHUTDOWN_GRACE_MS;
    // Jobs whose files are kept because a worker or native engine is not proven
    // gone (services/fileToolsService.js): their folders stay, with their records.
    const logRetained = () => {
      const held = heldJobs();
      let engines = 0;
      try { engines = unfinishedEngines().length; } catch { engines = -1; }
      if (held || engines) {
        logger.warn({ heldJobs: held, unfinishedEngineRecords: engines },
          "Shutdown: keeping temporary folders whose worker or native engine processes are not proven finished; another process removes them only once they are");
      }
    };
    const force = setTimeout(() => {
      logRetained();
      logger.warn("Grace period over; forcing exit");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    force.unref();

    cleanupTask?.stop?.();
    await new Promise(resolve => server.close(resolve)); // stop accepting, wait for open requests
    // Downloads finish before their temporary files are deleted; wait for those
    // deletions too, but only within the grace period (1 s kept for the steps below).
    const cleanup = await toolCleanupSettled({ timeoutMs: Math.max(0, deadline - Date.now() - 1000) });
    if (!cleanup.settled) {
      logger.warn({ pending: cleanup.pending }, "Shutdown: temporary-file cleanup still pending at the deadline; leftovers are removed at the next start");
    }
    logRetained();
    await getPool().close();
    await mongoose.disconnect().catch(() => {});
    logger.info("Shutdown complete");
    process.exit(exitCode);
  }

  // Memory that stays above the limit with nothing running would make every job
  // fail; exit gracefully (code 1) so the platform restarts a clean process.
  getPool().onMemoryStuck = () => shutdown("MEMORY_STUCK", 1);
  // Stage 8.2: one structured line per job instead of pdf-lib's plain-text warnings.
  getPool().onParserWarnings = info => logger.info(info, "PDF parser warnings");

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Stage 8.2: log as before, alert, and on an uncaught exception wait at most 3 s for
// the email before exiting with code 1 (utils/alerts.js).
installCrashHandlers({ logger, alerts });

start().catch(err => {
  logger.fatal({ err }, "Failed to start QuickConvert");
  process.exit(1);
});
