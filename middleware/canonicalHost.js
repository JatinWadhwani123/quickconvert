// One host for the whole site. In production, a GET or HEAD that reaches the app
// under any other host name (for example the service's *.onrender.com address)
// gets a 301 to the same path and query on the canonical site, so search engines
// index a single copy. The target is fixed, never taken from the request.
//
// /health and /health/ready answer on every host: Render's health check sends the
// custom domain as Host when one is verified, otherwise the onrender.com name.
// Other methods are left alone (a 301 would turn a POST into a GET).
// CANONICAL_REDIRECT=false switches this off without a code change.
const CANONICAL_ORIGIN = "https://quickconvert.online";
const HEALTH_PATHS = new Set(["/health", "/health/ready"]);

function canonicalHost({ enabled, origin = CANONICAL_ORIGIN }) {
  const canonical = new URL(origin);
  return (req, res, next) => {
    if (!enabled || (req.method !== "GET" && req.method !== "HEAD") || HEALTH_PATHS.has(req.path)) return next();
    const host = String(req.headers.host || "").trim().toLowerCase();
    if (!host || host === canonical.host) return next();
    res.redirect(301, canonical.origin + req.originalUrl);
  };
}

module.exports = { canonicalHost, CANONICAL_ORIGIN };
