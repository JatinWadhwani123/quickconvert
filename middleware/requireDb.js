const mongoose = require("mongoose");

const { unavailable } = require("../utils/httpError");

// Account features need MongoDB; file tools do not. When the database is down,
// account routes answer 503 instead of the whole site failing to start.
module.exports = function requireDb(req, res, next) {
  if (mongoose.connection.readyState === 1) return next();
  return next(unavailable("Accounts are temporarily unavailable. File tools still work.", "DATABASE_UNAVAILABLE", 30));
};
