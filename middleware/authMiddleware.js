const { loadSession, csrfMatches } = require("../services/sessions");
const { unauthorized, forbidden } = require("../utils/httpError");

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Authenticates the request from the HttpOnly session cookie (never from a header
// or the body) and, for state-changing methods, requires the session's CSRF token
// in X-CSRF-Token. Sets req.user, req.account and req.session.
async function authenticate(req, res, { optional = false } = {}) {
  const loaded = await loadSession(req, res);
  if (!loaded) {
    if (optional) return false;
    throw unauthorized("Please log in to continue.", "NOT_SIGNED_IN");
  }
  if (!SAFE_METHODS.has(req.method) && !csrfMatches(loaded.session, req.get("x-csrf-token"))) {
    throw forbidden("Your page is out of date. Reload it and try again.", "CSRF_INVALID");
  }
  req.session = loaded.session;
  req.user = { id: String(loaded.user._id) };
  req.account = loaded.user;
  return true;
}

module.exports = async function authMiddleware(req, res, next) {
  try {
    await authenticate(req, res);
    next();
  } catch (err) {
    next(err);
  }
};

// Same checks, but a request without a valid session continues anonymously.
module.exports.optional = async function optionalAuth(req, res, next) {
  try {
    await authenticate(req, res, { optional: true });
    next();
  } catch (err) {
    next(err);
  }
};
