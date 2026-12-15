const express = require("express");
const mongoose = require("mongoose");
const path = require("path");

const env = require("./config/env");
const applySecurityMiddleware = require("./middleware/security");
const { canonicalHost } = require("./middleware/canonicalHost");
const { globalLimiter, resetLimiter, contactLimiter } = require("./middleware/rateLimiters");
const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");
const requireDb = require("./middleware/requireDb");
const { csrfGuard, LEGACY_AUTH_PATHS } = require("./middleware/csrf");
const { passport } = require("./config/passport");
const { getPool } = require("./services/jobPool");
const { readAssetVersions, isCurrentVersion } = require("./utils/assetVersions");
const { indexStatus } = require("./utils/indexCheck");

const authRoutes = require("./routes/auth");
const googleAuthRoutes = require("./routes/googleAuth");
const resetRoutes = require("./routes/reset");
const contactRoutes = require("./routes/contact");
const teamRoutes = require("./routes/team");
const pageRoutes = require("./routes/pageRoutes");
const toolRoutes = require("./routes/toolRoutes");

const PUBLIC_DIR = path.join(__dirname, "public");
// Asset types that pages request with ?v=… (see staticOptions below).
const VERSIONED_ASSET = /\.(?:js|mjs|css|png|jpe?g|webp|svg|ico|woff2?)$/i;
const PDFJS_DIR = path.dirname(require.resolve("pdfjs-dist/package.json"));

function createApp({ logger, alerts } = {}) {
  const app = express();
  // Stage 8.2: alert emails for real server faults (utils/alerts.js; off without ALERT_EMAIL).
  app.locals.alerts = alerts || require("./utils/alerts").getAlerts(logger);

  applySecurityMiddleware(app, { logger });
  app.use(canonicalHost({ enabled: env.isProduction && env.CANONICAL_REDIRECT }));

  // Health checks first: not rate limited, no body parsing.
  app.get("/health", (req, res) => res.json({ ok: true }));
  app.get("/health/ready", (req, res) => {
    // Not ready when the database is down or the conversion workers keep failing
    // to start (Render then restarts the instance). Pool internals are not exposed.
    // "indexes" is the cached startup index check (utils/indexCheck.js: pending, ok,
    // mismatch or error). It is reported, not part of "ok": a mismatch needs a person
    // to look at it, and a restart would not fix it.
    const dbReady = mongoose.connection.readyState === 1;
    const processing = getPool().stats().healthy;
    const ok = dbReady && processing;
    res.status(ok ? 200 : 503).json({ ok, database: dbReady ? "up" : "down", processing: processing ? "up" : "down", indexes: indexStatus() });
  });

  // Clean URLs and 301s for duplicates must win over the raw static files.
  app.use(pageRoutes);
  app.use("/pages", notFoundHandler);

  // Static assets are served before the global rate limiter so one page view
  // (HTML + CSS + JS + images) does not burn through a shared NAT's budget.
  // Unversioned assets: a short cache, then revalidate. A versioned request (?v=…) gets a
  // year, immutable, but only when its ?v= is the version the current pages and scripts
  // reference (utils/assetVersions.js, read at startup): that URL changes whenever the file
  // does (test/assetPins.test.js fails if a versioned file changes without a new ?v=). Any
  // other ?v= (an old cached page after a deploy, or an instance not yet replaced) gets
  // "no-cache", so no browser or CDN keeps the wrong file under a versioned URL.
  // Production only, so a local preview never holds on to a file being edited.
  const assetVersions = readAssetVersions(PUBLIC_DIR);
  const staticOptions = {
    etag: true,
    maxAge: env.isProduction ? "1h" : 0,
    setHeaders(res, filePath) {
      const query = res.req?.query || {};
      if (env.isProduction && VERSIONED_ASSET.test(filePath) && Object.hasOwn(query, "v")) {
        const urlPath = String(res.req.originalUrl || "").split("?")[0];
        const current = typeof query.v === "string" && isCurrentVersion(assetVersions, urlPath, query.v);
        res.setHeader("Cache-Control", current ? "public, max-age=31536000, immutable" : "no-cache");
      }
      if (filePath.endsWith(".html")) {
        res.setHeader("Cache-Control", filePath.endsWith("auth-success.html") ? "no-store" : "public, max-age=300");
      }
      if (filePath.endsWith("auth-success.html")) res.setHeader("X-Robots-Tag", "noindex");
    }
  };
  app.use("/vendor/pdfjs/build", express.static(path.join(PDFJS_DIR, "legacy", "build"), { ...staticOptions, maxAge: "7d" }));
  app.use("/vendor/pdfjs/cmaps", express.static(path.join(PDFJS_DIR, "cmaps"), { maxAge: "7d" }));
  app.use("/vendor/pdfjs/standard_fonts", express.static(path.join(PDFJS_DIR, "standard_fonts"), { maxAge: "7d" }));
  app.use("/vendor/pdfjs/wasm", express.static(path.join(PDFJS_DIR, "wasm"), { maxAge: "7d" }));
  app.use(express.static(PUBLIC_DIR, staticOptions));

  app.use(globalLimiter);
  app.use(express.json({ limit: "100kb" }));
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));
  app.use(passport.initialize());
  app.use(csrfGuard);

  app.use(googleAuthRoutes);
  app.use("/api/reset", resetLimiter, requireDb, resetRoutes);
  app.use("/api/contact", contactLimiter, contactRoutes);
  // Mounted twice for backward compatibility: pages call /api/login and /api/auth/update.
  app.use("/api/auth", requireDb, authRoutes);
  app.use("/api/team", requireDb, teamRoutes);
  app.use("/api", requireDbForAuthPaths, authRoutes);
  app.use(toolRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

// Only the account paths under the legacy /api mount need the database.
function requireDbForAuthPaths(req, res, next) {
  if (LEGACY_AUTH_PATHS.test(req.path)) return requireDb(req, res, next);
  return next();
}

module.exports = { createApp };
