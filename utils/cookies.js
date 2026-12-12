// Minimal cookie helpers (only the OAuth state cookie uses them).
const env = require("../config/env");

function readCookie(req, name) {
  const header = req.get("cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

// HttpOnly, SameSite=Lax (sent on Google's top-level redirect back to us, never on
// cross-site subrequests) and Secure in production.
function cookieOptions(path, maxAgeMs) {
  return {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: "lax",
    path,
    ...(maxAgeMs ? { maxAge: maxAgeMs } : {})
  };
}

module.exports = { readCookie, cookieOptions };
