const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");

const env = require("../config/env");
const { clientIp } = require("../utils/clientIp");

// Per visitor, not per Cloudflare edge server (see utils/clientIp.js). IPv6
// addresses are grouped by /56 so one host cannot rotate through its subnet.
const keyGenerator = req => ipKeyGenerator(clientIp(req));

function createLimiter({ windowMs, max, message, code = "RATE_LIMITED" }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator,
    // Tests exercise many requests from one IP.
    skip: () => env.isTest && process.env.QC_TEST_RATE_LIMITS !== "1",
    handler: (req, res) => res.status(429).json({ error: { code, message }, msg: message })
  });
}

const globalLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 600,
  message: "Too many requests. Please slow down."
});

const authLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many authentication attempts. Please try again later."
});

const resetLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many password reset attempts. Please try again later."
});

const uploadLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "Too many file operations. Please wait a bit before trying again."
});

const contactLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: "Too many contact requests. Please try again later."
});

module.exports = {
  createLimiter,
  globalLimiter,
  authLimiter,
  resetLimiter,
  uploadLimiter,
  contactLimiter
};
