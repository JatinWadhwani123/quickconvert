// Minimal headless Edge/Chrome driver over the DevTools protocol (no extra
// dependencies). Used by the end-to-end browser tests; they are skipped when no
// browser is installed (set QC_BROWSER to point at one).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

function findBrowser() {
  const candidates = [
    process.env.QC_BROWSER,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  ].filter(Boolean);
  return candidates.find(file => fs.existsSync(file)) || null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function launchBrowser() {
  const browserPath = findBrowser();
  if (!browserPath) throw new Error("No browser found");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "qc-browser-"));
  const port = 9000 + Math.floor(Math.random() * 300);
  const proc = spawn(browserPath, [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--disable-extensions", "about:blank"
  ], { stdio: "ignore" });

  let targets = [];
  for (let i = 0; i < 100 && !targets.some(t => t.type === "page"); i += 1) {
    await sleep(150);
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { /* starting */ }
  }
  const page = targets.find(t => t.type === "page");
  if (!page) {
    proc.kill();
    throw new Error("Browser did not start");
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener("open", resolve));

  let seq = 0;
  const pending = new Map();
  const events = [];
  // Requests the browser was stopped from making (anything not on this machine).
  const blocked = [];
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Fetch.requestPaused") {
      const { requestId, request } = message.params;
      if (isLocal(request.url)) {
        send("Fetch.continueRequest", { requestId }).catch(() => { /* page gone */ });
      } else {
        blocked.push(request.url);
        send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => { /* page gone */ });
      }
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    } else if (message.method) {
      events.push(message);
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  async function evaluate(expression) {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async function waitFor(expression, timeoutMs = 15000, describe = "") {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch { /* page navigating */ }
      await sleep(100);
    }
    const where = await evaluate("location.pathname + location.search").catch(() => "?");
    throw new Error(`timed out waiting for ${expression} at ${where}${describe ? ` (${describe})` : ""}`);
  }

  async function navigate(url) {
    await send("Page.navigate", { url });
    await sleep(200);
    await waitFor("document.readyState === 'complete'");
  }

  // Page errors and CSP violations seen so far.
  const problems = () => events.filter(e =>
    e.method === "Runtime.exceptionThrown" ||
    (e.method === "Log.entryAdded" && e.params.entry.level === "error" && /Content Security Policy|Refused/i.test(e.params.entry.text)))
    .map(e => JSON.stringify(e.params).slice(0, 300));

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  await send("Network.enable");
  // Keep tests off the internet: pages load third-party scripts (analytics, ads).
  // Every request pauses here; the test server and other local URLs continue
  // unchanged, anything else fails as "blocked by client" before it is sent.
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });

  // Ends the whole browser process tree (on Windows, killing the main process
  // alone can leave its renderer and utility processes running), waits for the
  // main process to exit, then removes the temporary profile.
  // If the browser has already exited, nothing is killed: its pid may by now belong
  // to an unrelated process, and taskkill /T would end that process and its tree.
  // Returns { exited, profileRemoved, error? }; failures are also logged.
  async function close() {
    try { ws.close(); } catch { /* closed */ }
    const alreadyExited = proc.exitCode !== null || proc.signalCode !== null;
    const exited = alreadyExited
      ? Promise.resolve(true)
      : new Promise(resolve => proc.once("exit", () => resolve(true)));
    if (!alreadyExited) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else {
        proc.kill("SIGKILL");
      }
    }
    const didExit = await Promise.race([exited, sleep(5000).then(() => false)]);
    if (!didExit) {
      // Its processes may still use the profile: keep it rather than race them.
      console.warn(`The browser did not exit within 5 s; its profile ${path.basename(profile)} was kept`);
      return { exited: false, profileRemoved: false };
    }
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      return { exited: true, profileRemoved: true };
    } catch (err) {
      console.warn(`Could not remove the browser profile ${path.basename(profile)}: ${err.code}`);
      return { exited: true, profileRemoved: false, error: err.code };
    }
  }

  return { send, evaluate, waitFor, navigate, events, problems, close, blocked };
}

// The test server, other local addresses, and URLs that never touch the network.
function isLocal(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (["data:", "blob:", "about:"].includes(protocol)) return true;
    return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

module.exports = { findBrowser, launchBrowser, sleep, isLocal };
