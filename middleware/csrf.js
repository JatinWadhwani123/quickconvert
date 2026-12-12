const env = require("../config/env");
const { forbidden } = require("../utils/httpError");

// Account, team, reset and contact APIs (the ones that use or create a session).
// File-tool uploads are anonymous and keep the general origin check only.
const AUTH_PATHS = "register|login|2fa|change-password|me|update|logout|logout-all|account|session|sessions|verify-email";
const ACCOUNT_API = new RegExp(`^/api/(auth|team|reset|contact|${AUTH_PATHS})(/|$)`);
// The account router is also mounted at /api for older page URLs (see app.js).
const LEGACY_AUTH_PATHS = new RegExp(`^/(${AUTH_PATHS})(/|$)`);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requestOrigin(req) {
  const origin = req.get("origin");
  if (origin) return origin;
  const referer = req.get("referer");
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

// CSRF layers for state-changing account requests (the session's own token is
// checked in authMiddleware for signed-in routes):
//  1. The session cookie is SameSite=Lax: browsers do not attach it to
//     cross-site POST/PUT/DELETE requests.
//  2. Origin (or, failing that, Referer) is mandatory and must be one of ours.
//     Browsers always send Origin on POST/PUT/DELETE.
//  3. X-CSRF-Token must be present. A cross-site HTML form cannot set a header,
//     and a cross-site fetch that sets one needs a CORS preflight, which is
//     refused for origins we do not serve. Signed-in routes also check its value.
function csrfGuard(req, res, next) {
  if (!ACCOUNT_API.test(req.path)) return next();
  res.set("Cache-Control", "no-store");
  if (SAFE_METHODS.has(req.method)) return next();

  const origin = requestOrigin(req);
  if (!origin || !env.corsOrigins.includes(origin)) {
    return next(forbidden("This request was blocked because it did not come from QuickConvert.", "CSRF_ORIGIN"));
  }
  if (!req.get("x-csrf-token")) {
    return next(forbidden("Your page is out of date. Reload it and try again.", "CSRF_MISSING"));
  }
  next();
}

module.exports = { csrfGuard, ACCOUNT_API, LEGACY_AUTH_PATHS, requestOrigin };
