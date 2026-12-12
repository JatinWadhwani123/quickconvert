const env = require("../config/env");
const { unavailable } = require("./httpError");

let client = null;

// The Resend client is created lazily so the app can boot without an API key
// (local development, CI). Email features then answer 503 instead of crashing boot.
function getClient() {
  if (!env.mailEnabled) {
    throw unavailable("Email is not configured on this server.", "MAIL_NOT_CONFIGURED");
  }
  if (!client) {
    const { Resend } = require("resend");
    client = new Resend(env.RESEND_API_KEY);
  }
  return client;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function sendMail({ to, subject, html, replyTo, fromName = "QuickConvert" }) {
  const resend = getClient();
  const { error } = await resend.emails.send({
    from: `${fromName} <${env.MAIL_FROM}>`,
    to,
    subject,
    html,
    ...(replyTo ? { replyTo } : {})
  });
  if (error) {
    const err = new Error(`Email provider rejected the message: ${error.message || error.name || "unknown"}`);
    err.provider = error;
    throw err;
  }
}

module.exports = {
  sendMail,
  escapeHtml,
  isMailEnabled: () => env.mailEnabled
};
