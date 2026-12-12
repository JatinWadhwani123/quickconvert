const express = require("express");
const bcrypt = require("bcryptjs");
const speakeasy = require("speakeasy");
const QRCode = require("qrcode");
const { z } = require("zod");

const User = require("../models/user");
const Team = require("../models/team");
const authMiddleware = require("../middleware/authMiddleware");
const { authLimiter } = require("../middleware/rateLimiters");
const { signMfaToken, verifyToken } = require("../utils/tokens");
const secretBox = require("../utils/secretBox");
const sessions = require("../services/sessions");
const { verifyTotp } = require("../utils/totp");
const { issueCode, checkCode, consumeUpdate } = require("../utils/emailCodes");
const { sendMail } = require("../utils/mailer");
const { HttpError, badRequest, unauthorized, notFound, forbidden } = require("../utils/httpError");
const optionalAuth = authMiddleware.optional;

const router = express.Router();

const BCRYPT_ROUNDS = 10;
const emailSchema = z.string().trim().toLowerCase().pipe(z.email()).refine(value => value.length <= 254);
const passwordSchema = z.string().min(8, "Password must be at least 8 characters.").max(128);
const totpSchema = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.");

function parse(schema, body) {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const message = result.error.issues[0]?.message;
    throw badRequest(message && !/^Invalid input/.test(message) ? message : "Invalid request fields.", "VALIDATION_FAILED");
  }
  return result.data;
}

const AFTER = { returnDocument: "after" };

function emailNotVerified(action) {
  return forbidden(`Verify your email address before ${action}. Use “Verify email” in your dashboard.`, "EMAIL_NOT_VERIFIED");
}

function revokeSessions(user) {
  user.tokenVersion = (user.tokenVersion || 0) + 1;
}

// Body of every response that signs the browser in: the session itself travels
// only in the HttpOnly cookie; the page gets its CSRF token and profile.
const signedIn = (user, { csrfToken }) => ({ signedIn: true, user: user.toPublicJSON(), csrfToken });

router.post("/register", authLimiter, async (req, res) => {
  const body = parse(z.object({ email: emailSchema, password: passwordSchema }), req.body);

  if (await User.exists({ email: body.email })) {
    throw new HttpError(409, "An account with this email already exists. Try logging in.", "EMAIL_IN_USE");
  }

  const user = await User.create({
    email: body.email,
    password: await bcrypt.hash(body.password, BCRYPT_ROUNDS),
    authProvider: "local",
    emailVerified: false
  });

  const session = await sessions.startSession(req, res, user);
  res.status(201).json({ msg: "User registered", ...signedIn(user, session) });
});

router.post("/login", authLimiter, async (req, res) => {
  const body = parse(z.object({ email: emailSchema, password: z.string().min(1).max(128) }), req.body);
  const user = await User.findOne({ email: body.email });

  if (!user || !user.password || !(await bcrypt.compare(body.password, user.password))) {
    if (user && !user.password) {
      throw new HttpError(400, "This account uses Google sign-in. Continue with Google, or reset your password to add one.", "USE_GOOGLE");
    }
    throw new HttpError(400, "Incorrect email or password.", "INVALID_CREDENTIALS");
  }

  if (user.twoFactorEnabled) {
    // The password step is proven by a short-lived signed HttpOnly cookie.
    sessions.setMfaCookie(res, signMfaToken(user));
    return res.json({ requires2FA: true });
  }
  res.json(signedIn(user, await sessions.startSession(req, res, user)));
});

// Second login step: requires the short-lived cookie proving the password step passed.
router.post("/2fa/login", authLimiter, async (req, res) => {
  const body = parse(z.object({ token: totpSchema }), req.body);

  let payload;
  try {
    payload = verifyToken(sessions.readMfaCookie(req) || "", "mfa");
  } catch {
    throw unauthorized("Your sign-in attempt expired. Please enter your password again.", "MFA_EXPIRED");
  }

  const expired = () => unauthorized("Your sign-in attempt expired. Please enter your password again.", "MFA_EXPIRED");
  const user = await User.findById(payload.id);
  if (!user || !user.twoFactorEnabled || (user.tokenVersion || 0) !== payload.v) throw expired();

  // Atomic: attempts are reserved before checking, and a code is accepted once.
  const verified = await verifyTotp(user._id, body.token);
  if (!verified) throw badRequest("That code is incorrect or was already used.", "INVALID_OTP");
  if (!verified.twoFactorEnabled || (verified.tokenVersion || 0) !== payload.v) throw expired();
  res.json(signedIn(verified, await sessions.startSession(req, res, verified)));
});

router.post("/change-password", authLimiter, authMiddleware, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().min(1).max(128), newPassword: passwordSchema }), req.body);
  const user = req.account;

  if (!user.password) {
    throw badRequest("This account has no password yet. Use “Forgot password” on the login page to set one.", "NO_PASSWORD");
  }
  if (!(await bcrypt.compare(body.currentPassword, user.password))) {
    throw badRequest("Current password is incorrect.", "WRONG_PASSWORD");
  }

  user.password = await bcrypt.hash(body.newPassword, BCRYPT_ROUNDS);
  revokeSessions(user);
  await user.save();
  const session = await sessions.restartAfterSecurityChange(req, res, user);
  res.json({ message: "Password updated. Other devices have been signed out.", csrfToken: session.csrfToken });
});

router.get("/2fa/generate", authMiddleware, async (req, res) => {
  const user = req.account;
  if (user.twoFactorEnabled) throw badRequest("Two-factor authentication is already on. Turn it off first to set up a new device.", "2FA_ALREADY_ENABLED");
  // Otherwise someone who registered another person's address could lock that
  // person out by binding 2FA to their own authenticator.
  if (!user.isEmailVerified()) throw emailNotVerified("turning on two-factor authentication");

  const secret = speakeasy.generateSecret({ length: 20, name: `QuickConvert (${user.email})` });
  user.twoFactorSecret = secretBox.seal(secret.base32); // encrypted at rest (Security-2)
  user.twoFactorLastStep = 0;
  user.twoFactorFailures = 0;
  await user.save();

  res.json({ qr: await QRCode.toDataURL(secret.otpauth_url), secret: secret.base32 });
});

router.post("/2fa/verify", authLimiter, authMiddleware, async (req, res) => {
  const body = parse(z.object({ token: totpSchema }), req.body);
  const user = req.account;
  if (user.twoFactorEnabled) throw badRequest("Two-factor authentication is already on.", "2FA_ALREADY_ENABLED");
  if (!user.twoFactorSecret) throw badRequest("Start the setup first.", "2FA_NOT_STARTED");
  if (!user.isEmailVerified()) throw emailNotVerified("turning on two-factor authentication");

  const verified = await verifyTotp(user._id, body.token);
  if (!verified) throw badRequest("That code is incorrect.", "INVALID_OTP");

  const enabled = await User.findOneAndUpdate(
    { _id: user._id, twoFactorEnabled: false, twoFactorSecret: verified.twoFactorSecret },
    { $set: { twoFactorEnabled: true }, $inc: { tokenVersion: 1 } },
    AFTER
  );
  if (!enabled) throw badRequest("Two-factor setup changed. Please start again.", "2FA_NOT_STARTED");
  const session = await sessions.restartAfterSecurityChange(req, res, enabled);
  res.json({ message: "Two-factor authentication is on. Other devices have been signed out.", csrfToken: session.csrfToken });
});

// Turning 2FA off requires a current code (or the password), not just a session.
router.post("/2fa/disable", authLimiter, authMiddleware, async (req, res) => {
  const body = parse(z.object({ token: z.string().trim().optional(), password: z.string().max(128).optional() }), req.body);
  const user = req.account;
  if (!user.twoFactorEnabled) throw badRequest("Two-factor authentication is not on.", "2FA_NOT_ENABLED");

  const codeOk = Boolean(body.token && /^\d{6}$/.test(body.token) && await verifyTotp(user._id, body.token));
  const passwordOk = !codeOk && Boolean(body.password && user.password && await bcrypt.compare(body.password, user.password));
  if (!codeOk && !passwordOk) throw badRequest("Enter a current 6-digit code or your password.", "REAUTH_REQUIRED");

  const disabled = await User.findOneAndUpdate(
    { _id: user._id, twoFactorEnabled: true },
    {
      $set: { twoFactorEnabled: false, twoFactorSecret: "", twoFactorLastStep: 0, twoFactorFailures: 0, twoFactorLockedUntil: null },
      $inc: { tokenVersion: 1 }
    },
    AFTER
  );
  if (!disabled) throw badRequest("Two-factor authentication is not on.", "2FA_NOT_ENABLED");
  const session = await sessions.restartAfterSecurityChange(req, res, disabled);
  res.json({ message: "Two-factor authentication is off. Other devices have been signed out.", csrfToken: session.csrfToken });
});

// Email verification: proves the signed-in user controls the account's mailbox.
router.post("/verify-email/send", authLimiter, authMiddleware, async (req, res) => {
  const user = req.account;
  if (user.isEmailVerified()) return res.json({ msg: "Your email address is already verified.", verified: true });
  const issued = await issueCode("verify", { _id: user._id });
  if (!issued) {
    throw new HttpError(429, "A code was sent recently. Wait a minute (at most 10 codes a day) and try again.", "CODE_THROTTLED");
  }
  await sendMail({
    to: user.email,
    subject: "Verify your QuickConvert email address",
    html: `
      <h2>Verify your email</h2>
      <p>Your QuickConvert verification code is:</p>
      <h1 style="letter-spacing:4px">${issued.code}</h1>
      <p>It expires in 10 minutes. If you did not ask for this, you can ignore this email.</p>
    `
  });
  res.json({ msg: "We sent a 6-digit code to your email address." });
});

router.post("/verify-email/confirm", authLimiter, authMiddleware, async (req, res) => {
  const body = parse(z.object({ code: totpSchema }), req.body);
  const user = req.account;
  if (user.isEmailVerified()) return res.json({ msg: "Your email address is already verified.", verified: true });

  const checked = await checkCode("verify", { _id: user._id }, body.code);
  if (!checked) throw badRequest("The code is incorrect or has expired. Request a new one.", "INVALID_CODE");
  const { filter, update } = consumeUpdate("verify", user._id, checked.hash, { $set: { emailVerified: true } });
  const done = await User.findOneAndUpdate(filter, update, AFTER);
  if (!done) throw badRequest("The code is incorrect or has expired. Request a new one.", "INVALID_CODE");
  // The account's privileges changed: issue this browser a new session id.
  const session = await sessions.startSession(req, res, done, { deviceId: req.session.deviceId, csrfToken: req.session.csrfToken });
  res.json({ msg: "Email address verified.", verified: true, csrfToken: session.csrfToken });
});

// Session state for the page: whether it is signed in, the profile and the CSRF
// token it must send on state-changing requests. Never cached.
router.get("/session", optionalAuth, (req, res) => {
  if (!req.account) return res.json({ signedIn: false });
  res.json({ signedIn: true, user: req.account.toPublicJSON(), csrfToken: req.session.csrfToken });
});

// Signs this browser out. Works (and clears the cookies) even if the session has
// already expired; a valid session must present its CSRF token.
router.post("/logout", optionalAuth, async (req, res) => {
  await sessions.endSession(req, res);
  res.json({ msg: "Signed out." });
});

// Browsers signed in to this account; any of them can be signed out.
router.get("/sessions", authMiddleware, async (req, res) => {
  res.json(await sessions.listDevices(req.account._id, req.session.deviceId));
});

router.delete("/sessions/:id", authMiddleware, async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-f0-9]{24}$/.test(id)) throw badRequest("Unknown device.", "VALIDATION_FAILED");
  const removed = await sessions.endDevice(req.account._id, id);
  if (!removed) throw notFound("That device is already signed out.");
  if (id === req.session.deviceId) sessions.clearSessionCookies(res);
  res.json({ msg: "Device signed out.", current: id === req.session.deviceId });
});

// The one-time exchange of pre-cookie login tokens (POST /session/upgrade) was
// removed (Security-1). Login tokens are never accepted.

router.get("/me", authMiddleware, (req, res) => {
  res.json(req.account.toPublicJSON());
});

router.put("/update", authMiddleware, async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().max(80) }), req.body);
  req.account.name = body.name;
  await req.account.save();
  res.json({ msg: "Profile updated", name: req.account.name });
});

router.post("/logout-all", authMiddleware, async (req, res) => {
  revokeSessions(req.account);
  await req.account.save();
  await sessions.endAllSessions(req.account._id);
  sessions.clearSessionCookies(res);
  res.json({ msg: "Signed out on all devices." });
});

// Right to erasure: removes the account, its owned teams and its memberships.
router.delete("/account", authLimiter, authMiddleware, async (req, res) => {
  const body = parse(z.object({ password: z.string().max(128).optional(), confirmEmail: z.string().max(254).optional() }), req.body);
  const user = req.account;

  if (user.password) {
    if (!body.password || !(await bcrypt.compare(body.password, user.password))) {
      throw badRequest("Enter your password to delete the account.", "REAUTH_REQUIRED");
    }
  } else if ((body.confirmEmail || "").trim().toLowerCase() !== user.email) {
    throw badRequest("Type your email address to confirm.", "REAUTH_REQUIRED");
  }

  await Team.deleteMany({ owner: user._id });
  await Team.updateMany({ members: user._id }, { $pull: { members: user._id } });
  const deleted = await User.deleteOne({ _id: user._id });
  if (!deleted.deletedCount) throw notFound("Account not found.");
  await sessions.endAllSessions(user._id);
  sessions.clearSessionCookies(res);
  res.json({ msg: "Your account has been deleted." });
});

module.exports = router;
