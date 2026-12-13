const compression = require("compression");
const cors = require("cors");
const helmet = require("helmet");
const pinoHttp = require("pino-http");

const env = require("../config/env");
const { forbidden } = require("../utils/httpError");

const GOOGLE_ADS = [
  "https://pagead2.googlesyndication.com",
  "https://tpc.googlesyndication.com",
  "https://*.googlesyndication.com",
  "https://googleads.g.doubleclick.net",
  "https://*.doubleclick.net",
  "https://adservice.google.com",
  "https://*.adtrafficquality.google",
  "https://www.google.com"
];
const GOOGLE_ANALYTICS = [
  "https://www.googletagmanager.com",
  "https://*.googletagmanager.com",
  "https://www.google-analytics.com",
  "https://*.google-analytics.com",
  "https://*.analytics.google.com"
];

const STATIC_ASSET = /\.(?:css|js|mjs|png|jpe?g|webp|svg|ico|gif|woff2?|ttf|map|txt|xml|bcmap|pfb)$/i;

// Never log query strings: they can carry tokens or personal data.
function stripQuery(url = "") {
  const index = url.indexOf("?");
  return index === -1 ? url : url.slice(0, index);
}

function applySecurityMiddleware(app, { logger } = {}) {
  app.set("trust proxy", env.trustProxy);
  app.disable("x-powered-by");

  if (env.ENABLE_REQUEST_LOGS) {
    app.use(pinoHttp({
      ...(logger ? { logger } : {}),
      redact: ["req.headers.authorization", "req.headers.cookie"],
      // The temporary /api/_ipcheck diagnostic (Stage 5.2b) is never logged.
      autoLogging: { ignore: req => (req.method === "GET" && STATIC_ASSET.test(stripQuery(req.url))) || stripQuery(req.url) === "/api/_ipcheck" },
      serializers: {
        req: req => ({ id: req.id, method: req.method, url: stripQuery(req.url), remoteAddress: req.remoteAddress }),
        res: res => ({ statusCode: res.statusCode })
      },
      customProps: req => ({ requestId: req.id })
    }));
  }

  app.use(compression());

  // Browsers always send Origin on cross-site POSTs. Refuse state-changing requests
  // from origins we do not serve, so other sites cannot use our CPU or accounts.
  app.use((req, res, next) => {
    const origin = req.get("origin");
    if (!origin || req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    if (env.corsOrigins.includes(origin)) return next();
    return next(forbidden("Requests from this origin are not allowed.", "ORIGIN_NOT_ALLOWED"));
  });

  app.use(cors({
    origin(origin, callback) {
      callback(null, !origin || env.corsOrigins.includes(origin));
    },
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    // No Authorization header: sign-in is by HttpOnly cookie only (Security-1).
    allowedHeaders: ["Content-Type", "X-CSRF-Token"],
    exposedHeaders: ["Content-Disposition", "X-QC-Notice", "X-QC-Stats"]
  }));

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        // No 'unsafe-inline': every page script is an external file, so injected
        // markup cannot run code. Inline event-handler attributes (onclick=…) are
        // blocked as well (Helmet's default "script-src-attr 'none'"). JSON-LD
        // blocks are data, not scripts, and are unaffected.
        "script-src": ["'self'", "'wasm-unsafe-eval'", ...GOOGLE_ANALYTICS, ...GOOGLE_ADS],
        "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        "font-src": ["'self'", "https://fonts.gstatic.com", "data:"],
        "img-src": ["'self'", "data:", "blob:", "https:"],
        "connect-src": ["'self'", ...GOOGLE_ANALYTICS, ...GOOGLE_ADS],
        "frame-src": ["'self'", ...GOOGLE_ADS],
        "worker-src": ["'self'", "blob:"],
        "object-src": ["'none'"],
        "base-uri": ["'self'"],
        "form-action": ["'self'"],
        "frame-ancestors": ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" }
  }));
}

module.exports = applySecurityMiddleware;
module.exports.stripQuery = stripQuery;
