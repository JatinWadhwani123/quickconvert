const fs = require("fs");
const path = require("path");

const cron = require("node-cron");

const env = require("../config/env");
const { uploadRoot, uploadsBase, instanceId } = require("../middleware/upload");
const { RECORD, FOLDER_PATTERN, STAGING_PATTERN, ENGINES_DIR, ensureOwnFolder, readRecord, ownerStatus } = require("./uploadOwner");
const engineRecords = require("./engineRecords");

// A folder renamed to this prefix has been proven dead by a cleaner (the rename is
// done only after the proof), so whatever is left in it may be removed later.
const DEAD_PREFIX = ".dead-";
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

// Folders and items kept because their owner could not be proven dead are logged
// once per process (name and reason only, never a path).
const reported = new Set();
function reportKept(logger, item, reason) {
  const key = `${item}\u0000${reason}`;
  if (reported.has(key)) return;
  reported.add(key);
  logger.warn?.({ item, reason }, "Upload cleanup: kept an item whose owner cannot be proven dead; remove it by hand once no QuickConvert process uses it");
}

const inUsePaths = () => require("../services/fileToolsService").inUsePaths();

// Removes what is left of a folder proven dead: everything except its ownership
// record first, then the record and the folder last. A failure part-way leaves the
// record in place (the evidence), and a later run finishes the job. True when gone.
async function removeDeadRemains(dir, { logger = console, rm = fs.promises.rm } = {}) {
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if (err.code === "ENOENT") return true;
    logger.warn?.({ item: path.basename(dir), code: err.code }, "Upload cleanup: could not finish removing a dead process's folder; will retry");
    return false;
  }
  let failed = false;
  for (const name of names.filter(name => name !== RECORD)) {
    try {
      await rm(path.join(dir, name), RM_OPTIONS);
    } catch (err) {
      failed = true;
      logger.warn?.({ item: path.basename(dir), entry: name, code: err.code }, "Upload cleanup: could not finish removing a dead process's folder; will retry");
    }
  }
  if (failed) return false; // the ownership record stays until everything else is gone
  try {
    await rm(dir, RM_OPTIONS);
    return true;
  } catch (err) {
    logger.warn?.({ item: path.basename(dir), code: err.code }, "Upload cleanup: could not finish removing a dead process's folder; will retry");
    return false;
  }
}

// Removes a folder whose owner AND every native engine it recorded were proven
// dead. The evidence is logged first. It is then renamed to .dead-<id> (atomic,
// and on Windows refused while a file inside is open), so a removal that fails
// half-way never leaves a p-* folder without its record.
async function removeDeadFolder(name, { record, ownerReason, logger }) {
  logger.info?.({ item: name, ownerPid: record?.pid ?? null, ownerPlatform: record?.platform ?? null, reason: ownerReason },
    "Upload cleanup: removing the folder of a QuickConvert process proven dead (and with no engine process left)");
  const from = path.join(uploadsBase, name);
  const to = path.join(uploadsBase, DEAD_PREFIX + name.slice(2) + "-" + Date.now().toString(36));
  try {
    await fs.promises.rename(from, to);
  } catch (err) {
    if (err.code !== "ENOENT") logger.warn?.({ item: name, code: err.code }, "Upload cleanup: could not remove a dead process's folder; will retry");
    return false;
  }
  await removeDeadRemains(to, { logger });
  return true;
}

// Job folders named by this process's own engine records (any state): never swept
// by age while such a record exists.
function engineProtected() {
  const { records } = engineRecords.list(path.join(uploadRoot, ENGINES_DIR));
  return new Set(records.map(entry => entry.record?.workDir).filter(Boolean));
}

// One cleanup pass over uploads/:
//  * our own folder: items older than the TTL that no request still uses, never the
//    engine records or a job folder an engine record names;
//  * other processes' folders: removed only when ownerStatus() proves the owner
//    dead AND every engine record in it is proven finished; anything else is kept
//    ("unknown" is logged once);
//  * anything else (old flat files, folders being created, foreign names): kept and logged.
async function cleanupUploads({ olderThanMs = env.TEMP_FILE_TTL_MINUTES * 60 * 1000, logger = console, statusOf = ownerStatus, enginesOf = folder => engineRecords.folderStatus(folder) } = {}) {
  const summary = { ownRemoved: 0, deadFolders: 0, kept: 0 };
  try {
    ensureOwnFolder(uploadRoot, instanceId);
  } catch (err) {
    logger.warn?.({ code: err.code }, "Upload cleanup: could not recreate this process's upload folder");
  }

  // 1. Our own folder.
  const cutoff = Date.now() - olderThanMs;
  const busy = inUsePaths();
  const protectedJobs = engineProtected();
  const own = await fs.promises.readdir(uploadRoot).catch(() => []);
  for (const name of own) {
    if (name === RECORD || name === ENGINES_DIR || protectedJobs.has(name)) continue;
    const target = path.join(uploadRoot, name);
    if (busy.has(target)) continue;
    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat || stat.mtimeMs > cutoff) continue;
    try {
      await fs.promises.rm(target, RM_OPTIONS);
      summary.ownRemoved += 1;
    } catch (err) {
      logger.warn?.({ item: name, code: err.code }, "Upload cleanup: could not remove an expired item; will retry");
    }
  }

  // 2. Everything else in uploads/.
  const entries = await fs.promises.readdir(uploadsBase, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const name = entry.name;
    if (name === ".gitkeep" || path.join(uploadsBase, name) === uploadRoot) continue;
    if (entry.isDirectory() && name.startsWith(DEAD_PREFIX)) {
      // Only ever created after the proof (owner and engines dead): finish removing.
      await removeDeadRemains(path.join(uploadsBase, name), { logger });
      continue;
    }
    if (entry.isDirectory() && FOLDER_PATTERN.test(name)) {
      const folder = path.join(uploadsBase, name);
      const record = readRecord(folder);
      const status = await statusOf(record, { ownInstanceId: instanceId });
      if (status.verdict === "dead") {
        // The server is gone, but a native engine it started may still be running.
        const engines = enginesOf(folder);
        if (engines.verdict === "finished") {
          if (await removeDeadFolder(name, { record, ownerReason: status.reason, logger })) summary.deadFolders += 1;
        } else {
          summary.kept += 1;
          reportKept(logger, name, engines.verdict === "unknown" ? `its owner is dead, but it ${engines.reason}` : `its owner is dead, but ${engines.reason}`);
        }
      } else if (status.verdict === "unknown") {
        summary.kept += 1;
        reportKept(logger, name, status.reason);
      }
      continue;
    }
    summary.kept += 1;
    reportKept(logger, name, entry.isDirectory() && STAGING_PATTERN.test(name)
      ? "folder still being created, or its creation was interrupted"
      : "not owned by any QuickConvert process folder (left by an older version?)");
  }
  return summary;
}

// At startup: remove dead processes' folders before the server accepts requests.
// Never touches a live process's files (ownership must be proven, see above).
async function cleanupAtBoot(logger = console) {
  // Windows: wait until our own record carries this process's exact identity, so no
  // other process can mistake us for a dead owner (utils/uploadOwner.js).
  await require("../middleware/upload").ownerIdentityReady;
  return cleanupUploads({ logger });
}

function startUploadCleanupJob(logger = console) {
  return cron.schedule("*/10 * * * *", () => {
    cleanupUploads({ logger }).catch(err => logger.error?.({ err }, "Upload cleanup failed"));
  });
}

module.exports = {
  cleanupUploads,
  cleanupAtBoot,
  startUploadCleanupJob,
  removeDeadRemains,
  DEAD_PREFIX
};
