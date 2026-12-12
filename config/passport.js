const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;

const env = require("./env");

let configured = false;

// Registers the Google strategy only when credentials exist, so the app can boot
// (locally, in CI) without them. Returns whether Google sign-in is available.
function configurePassport() {
  if (configured) return env.googleAuthEnabled;
  configured = true;
  if (!env.googleAuthEnabled) return false;

  passport.use(new GoogleStrategy({
    clientID: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${env.SITE_URL}/auth/google/callback`,
    proxy: true
  }, (accessToken, refreshToken, profile, done) => done(null, profile)));

  return true;
}

module.exports = { passport, configurePassport };
