// Stage 8.2: short alert emails to the site owner when something is really wrong
// (an unhandled server error, a crash, the database unreachable, an unexpected
// database index). They go through the existing mailer to ALERT_EMAIL, which is set
// only in the host's settings; without it alerts are off and only the logs change.
//
// What an alert never contains: email addresses, IP addresses, file names, query
// strings, request bodies, error messages or stack traces. Those stay in the logs; the
// email names the request ID to search for there.
//
// Limits, to protect the email quota that password-reset codes also use: one email per
// alert type per 15 minutes (later events are counted into the next one) and at most
// 10 alert emails per day. Sending never throws and never delays a visitor's response.
const os = require("os");

const PER_TYPE_MS = 15 * 60 * 1000;
const DAILY_CAP = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUBJECT_PREFIX = "[QuickConvert alert]";

const TYPES = {
  UNHANDLED_ERROR: "Unhandled server error",
  UNCAUGHT_EXCEPTION: "Server crashed (uncaught exception)",
  UNHANDLED_REJECTION: "Unhandled promise rejection",
  DATABASE_UNREACHABLE: "Database unreachable",
  INDEX_MISMATCH: "Database index check found a problem",
  TEST: "Alerts are on"
};

// Keeps only short, plain values: letters, digits and a few separators.
function clean(value, max = 80) {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value).replace(/[^\w .:/#@()+-]/g, "").replace(/\S+@\S+/g, "[removed]").slice(0, max) || undefined;
}

// A request path without its query string or fragment.
function routeOf(value) {
  if (!value) return undefined;
  return clean(String(value).split(/[?#]/)[0], 120);
}

function formatTime(date) {
  const utc = date.toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const ist = new Date(date.getTime() + 330 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19) + " IST";
  return `${utc} (${ist})`;
}

function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function createAlerts({
  to = null,
  send = null,
  logger = null,
  now = () => Date.now(),
  commit = process.env.RENDER_GIT_COMMIT,
  instance = process.env.RENDER_INSTANCE_ID || os.hostname()
} = {}) {
  const enabled = Boolean(to && send);
  const lastSent = new Map(); // type -> time of the last email
  const pending = new Map(); // type -> { count, since } events held back since then
  let dayStart = now();
  let sentToday = 0;

  function message(type, fields, held, at) {
    const rows = [
      ["Alert", TYPES[type] || type],
      ["Time", formatTime(new Date(at))],
      ["Error", clean(fields.errorName)],
      ["Code", clean(fields.code)],
      ["Status", clean(fields.status)],
      ["Route", routeOf(fields.route)],
      ["Request ID", clean(fields.requestId)],
      ["Details", fields.details?.length ? fields.details.map(d => clean(d, 120)).filter(Boolean).join("; ") : undefined],
      ["Commit", clean(commit ? String(commit).slice(0, 7) : undefined)],
      ["Instance", clean(instance)]
    ].filter(([, value]) => value !== undefined);
    if (held) rows.push(["Also", `${held.count} more of this type since ${formatTime(new Date(held.since))}`]);
    const subject = `${SUBJECT_PREFIX} ${TYPES[type] || type}${fields.status ? ` (${clean(fields.status)})` : ""}`;
    const html = [
      `<h2>${escapeHtml(TYPES[type] || type)}</h2>`,
      "<table>",
      ...rows.map(([k, v]) => `<tr><td><strong>${escapeHtml(k)}</strong></td><td>${escapeHtml(v)}</td></tr>`),
      "</table>",
      type === "TEST"
        ? "<p>This is a test. Alert emails from QuickConvert reach this address. Remove ALERT_TEST from the host's settings now.</p>"
        : "<p>Full details are in Render → Logs. Search for the request ID (or the time above).</p>",
      "<p>No visitor data is included in this email.</p>"
    ].join("\n");
    return { subject, html };
  }

  // Returns what happened: "off", "held" (counted into a later email), "capped",
  // "sent" or "failed". Never throws.
  async function alert(type, fields = {}) {
    try {
      if (!enabled) return "off";
      const at = now();
      if (at - dayStart >= DAY_MS) { dayStart = at; sentToday = 0; }
      const last = lastSent.get(type);
      if (last !== undefined && at - last < PER_TYPE_MS) {
        const held = pending.get(type) || { count: 0, since: at };
        held.count += 1;
        pending.set(type, held);
        return "held";
      }
      if (sentToday >= DAILY_CAP) {
        logger?.warn?.({ alert: type }, "Alert email not sent: daily limit reached");
        return "capped";
      }
      const held = pending.get(type);
      pending.delete(type);
      lastSent.set(type, at);
      sentToday += 1;
      const { subject, html } = message(type, fields, held, at);
      await send({ to, subject, html, fromName: "QuickConvert Alerts" });
      logger?.info?.({ alert: type, requestId: clean(fields.requestId) }, "Alert email sent");
      return "sent";
    } catch (err) {
      logger?.warn?.({ alert: type, err: { name: err?.name, code: err?.code } }, "Alert email could not be sent");
      return "failed";
    }
  }

  // For a process that is about to exit: waits for the email at most timeoutMs.
  function alertAndWait(type, fields, timeoutMs = 3000) {
    return Promise.race([alert(type, fields), new Promise(resolve => setTimeout(() => resolve("timeout"), timeoutMs).unref())]);
  }

  return { enabled, alert, alertAndWait, message };
}

// The index check's findings as "collection.index" names only (as logged since 5.2c).
function indexFindingNames(findings = []) {
  return [...new Set(findings.map(f => `${f.collection}.${f.name}`))];
}

// Process-level crash handlers (used by server.js): log, alert, and for an uncaught
// exception wait at most 3 s for the email before exiting with code 1, as before.
function installCrashHandlers({ logger, alerts, exit = code => process.exit(code), waitMs = 3000 }) {
  process.on("unhandledRejection", reason => {
    logger.error({ err: reason }, "Unhandled promise rejection");
    alerts.alert("UNHANDLED_REJECTION", { errorName: reason?.name, code: reason?.code });
  });
  let crashing = false;
  process.on("uncaughtException", async err => {
    if (crashing) return;
    crashing = true;
    logger.fatal({ err }, "Uncaught exception; exiting");
    await alerts.alertAndWait("UNCAUGHT_EXCEPTION", { errorName: err?.name, code: err?.code }, waitMs).catch(() => {});
    exit(1);
  });
}

let shared = null;

// The app's alerts, from the environment. Tests use createAlerts() directly.
function getAlerts(logger) {
  if (!shared) {
    const env = require("../config/env");
    const mailer = require("./mailer");
    shared = createAlerts({
      to: env.alertsEnabled ? env.ALERT_EMAIL : null,
      // Looked up at send time, so a test stub on mailer.sendMail is used.
      send: env.alertsEnabled ? message => mailer.sendMail(message) : null,
      logger
    });
  }
  return shared;
}

module.exports = { createAlerts, getAlerts, indexFindingNames, installCrashHandlers, TYPES, PER_TYPE_MS, DAILY_CAP, SUBJECT_PREFIX };
