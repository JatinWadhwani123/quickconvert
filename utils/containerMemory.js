// Memory as the container sees it (Linux cgroups), for the job watchdog.
//
// Render, like most hosts, runs the service inside a cgroup and restarts it when
// the cgroup runs out of memory. That total covers EVERY process in the container
// (an `npm start` parent, Ghostscript, LibreOffice …), not only this Node process's
// RSS. Page cache (recently written files) is also charged to the cgroup, but the
// kernel reclaims it before killing anything, so the figure that matters is the
// unreclaimable part: anonymous memory + shmem (tmpfs files) + kernel memory.
// Process RSS is NOT that figure: it also counts the shared, file-backed pages of
// the node binary and native libraries (70–90 MB measured on Linux), which the
// kernel can drop, and it misses other processes in the container.
//
// On Windows/macOS, or when the files are not readable, everything returns null and
// the watchdog falls back to process RSS alone.
const fs = require("fs");
const path = require("path");

function readNumber(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    if (text === "max") return Infinity;
    const value = Number(text);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function parseStat(text) {
  const stat = {};
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value !== undefined && /^\d+$/.test(value)) stat[key] = Number(value);
  }
  return stat;
}

// This process's own cgroup v2 directory. In a container with a cgroup namespace
// (Docker, most hosts) that is the root itself; under systemd it is a sub-group
// such as /sys/fs/cgroup/system.slice/x.scope, found through /proc/self/cgroup.
function ownCgroupDir(root) {
  try {
    const line = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find(entry => entry.startsWith("0::"));
    const rel = line ? line.slice(3).trim() : "";
    const dir = path.join(root, rel);
    if (rel && rel !== "/" && fs.existsSync(path.join(dir, "memory.current"))) return dir;
  } catch { /* not Linux or not readable */ }
  return root;
}

// Finds the cgroup files once. `root` is injectable for tests.
function detect(root) {
  if (root === undefined) {
    if (process.platform !== "linux") return null;
    root = ownCgroupDir("/sys/fs/cgroup");
  }
  const v2 = path.join(root, "memory.current");
  if (fs.existsSync(v2)) {
    return {
      version: 2,
      limitFile: path.join(root, "memory.max"),
      currentFile: v2,
      statFile: path.join(root, "memory.stat"),
      unreclaimable: stat => (stat.anon ?? 0) + (stat.shmem ?? 0) + (stat.kernel ?? 0)
    };
  }
  const v1 = path.join(root, "memory");
  if (fs.existsSync(path.join(v1, "memory.usage_in_bytes"))) {
    return {
      version: 1,
      limitFile: path.join(v1, "memory.limit_in_bytes"),
      currentFile: path.join(v1, "memory.usage_in_bytes"),
      statFile: path.join(v1, "memory.stat"),
      unreclaimable: stat => (stat.total_rss ?? stat.rss ?? 0) + (stat.total_shmem ?? stat.shmem ?? 0)
    };
  }
  return null;
}

function createContainerMemory(root) {
  const files = detect(root);
  return {
    available: Boolean(files),
    // True when the cgroup has a memory limit, i.e. it is the container boundary
    // the host enforces (not, say, a whole desktop session without a limit).
    get limited() { return Boolean(this.read()?.limitBytes); },
    version: files?.version ?? null,
    // Snapshot for logs: limit, total charged (incl. cache) and unreclaimable bytes.
    read() {
      if (!files) return null;
      let stat = {};
      try { stat = parseStat(fs.readFileSync(files.statFile, "utf8")); } catch { /* unreadable */ }
      const limit = readNumber(files.limitFile);
      return {
        version: files.version,
        limitBytes: limit === Infinity || limit === null || limit > 2 ** 60 ? null : limit,
        currentBytes: readNumber(files.currentFile),
        unreclaimableBytes: files.unreclaimable(stat) || null
      };
    },
    // Cheap read for the watchdog (one small file): unreclaimable bytes or null.
    unreclaimableBytes() {
      if (!files) return null;
      try {
        return files.unreclaimable(parseStat(fs.readFileSync(files.statFile, "utf8"))) || null;
      } catch {
        return null;
      }
    }
  };
}

module.exports = { createContainerMemory, parseStat };
