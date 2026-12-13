// TEMPORARY diagnostic (Stage 5.2b), removed once the measurement is done.
// GET /api/_ipcheck shows the caller how the app sees THEIR OWN request: the
// address Express derives, the socket address and the forwarding headers that
// arrived with it. That tells us which header carries the visitor's address
// behind Render, so rate limits can count per visitor.
// - Off unless IPCHECK_ENABLED=true (otherwise the route does not exist: 404).
// - Cache-Control: no-store; rate limited; never logged (middleware/security.js).
const express = require("express");
const { ipKeyGenerator } = require("express-rate-limit");

const { clientIp } = require("../utils/clientIp");
const { createLimiter } = require("../middleware/rateLimiters");

const PATH = "/api/_ipcheck";
const HEADERS = ["x-forwarded-for", "x-real-ip", "true-client-ip", "cf-connecting-ip", "forwarded", "x-envoy-external-address", "x-client-ip"];

function ipcheck({ enabled }) {
  const router = express.Router();
  if (!enabled) return router;
  const limiter = createLimiter({ windowMs: 15 * 60 * 1000, max: 10, message: "Too many requests. Please try again later." });
  router.get(PATH, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  }, limiter, (req, res) => {
    const headers = {};
    for (const name of HEADERS) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    const chosen = clientIp(req);
    res.json({
      note: "Your own request, as the app sees it (temporary diagnostic).",
      reqIp: req.ip,
      socket: req.socket.remoteAddress,
      chosen,
      rateLimitKey: ipKeyGenerator(chosen),
      headers,
      headerNames: Object.keys(req.headers).sort()
    });
  });
  return router;
}

module.exports = { ipcheck, PATH };
