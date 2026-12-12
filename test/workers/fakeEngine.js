// Stand-in for a native engine's descendant (like LibreOffice's soffice.bin), used
// by test/engines.test.js. It is NOT Ghostscript or LibreOffice: it proves how our
// code handles real OS processes, not how those binaries behave.
//
//   node fakeEngine.js <writeDir> <reportDir> <lifeMs> [tag]
//
// Every 100 ms it appends to <writeDir>/<tag>.writes (the job folder it "works" in)
// and records any failed write; it exits by itself after <lifeMs>. Reports go to
// <reportDir> (outside uploads/): <tag>.json at start (pid, and on Linux its process
// group and session), <tag>.done.json at the end (writes, errors).
const fs = require("fs");
const path = require("path");

const [writeDir, reportDir, lifeMs, tag = "grand"] = process.argv.slice(2);
const info = { pid: process.pid };
if (process.platform === "linux") {
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // state, ppid, pgrp, session, ...
  info.pgid = Number(fields[2]);
  info.sid = Number(fields[3]);
}
fs.writeFileSync(path.join(reportDir, `${tag}.json`), JSON.stringify(info));

let writes = 0;
const errors = [];
const timer = setInterval(() => {
  try {
    fs.appendFileSync(path.join(writeDir, `${tag}.writes`), `${Date.now()}\n`);
    writes += 1;
  } catch (err) {
    errors.push(err.code || String(err));
  }
}, 100);

setTimeout(() => {
  clearInterval(timer);
  fs.writeFileSync(path.join(reportDir, `${tag}.done.json`), JSON.stringify({ writes, errors }));
  process.exit(0);
}, Number(lifeMs) || 1000);
