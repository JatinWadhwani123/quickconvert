const express = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");

const User = require("../models/user");
const { isEmailVerified } = require("../models/user");
const { sendMail } = require("../utils/mailer");
const { issueCode, checkCode, consumeUpdate } = require("../utils/emailCodes");
const { badRequest } = require("../utils/httpError");
const { endAllSessions } = require("../services/sessions");

const router = express.Router();

const emailSchema = z.string().trim().toLowerCase().pipe(z.email());
const GENERIC = "If an account exists for that email, a code has been sent.";

router.post("/send-otp", async (req, res) => {
  const parsed = z.object({ email: emailSchema }).safeParse(req.body ?? {});
  if (!parsed.success) throw badRequest("Enter a valid email address.", "INVALID_EMAIL");

  // Atomic: at most one code per minute and ten per day per account, however many
  // requests arrive at once. The same answer is given whether or not the account
  // exists (no account enumeration).
  const issued = await issueCode("reset", { email: parsed.data.email });
  if (!issued) return res.json({ msg: GENERIC });

  await sendMail({
    to: issued.user.email,
    subject: "Your QuickConvert password reset code",
    fromName: "QuickConvert Support",
    html: `
      <h2>Password reset</h2>
      <p>Your QuickConvert code is:</p>
      <h1 style="letter-spacing:4px">${issued.code}</h1>
      <p>It expires in 10 minutes. If you did not ask for this, you can ignore this email.</p>
    `
  });

  res.json({ msg: GENERIC });
});

router.post("/verify-reset", async (req, res) => {
  // The new password must be typed twice (Stage 7.3). Checked before the code, so a
  // mismatch saves nothing and does not use up one of the code's attempts.
  const confirm = req.body?.confirmPassword;
  if (typeof confirm !== "string" || !confirm) throw badRequest("Confirm your new password.", "CONFIRM_REQUIRED");
  if (typeof req.body?.newPassword === "string" && confirm !== req.body.newPassword) {
    throw badRequest("The two passwords don't match. Type the same new password in both boxes.", "PASSWORD_MISMATCH");
  }

  const parsed = z.object({
    email: emailSchema,
    otp: z.string().trim().regex(/^\d{6}$/),
    newPassword: z.string().min(8).max(128)
  }).safeParse(req.body ?? {});
  if (!parsed.success) throw badRequest("Enter your email, the 6-digit code and a new password of 8 to 128 characters.", "VALIDATION_FAILED");

  const { email, otp, newPassword } = parsed.data;
  const invalid = () => badRequest("The code is incorrect or has expired. Request a new one.", "INVALID_OTP");

  // Reserves an attempt atomically before comparing: parallel guesses cannot exceed
  // the limit, and the code is destroyed after the fifth wrong one.
  const checked = await checkCode("reset", { email }, otp);
  if (!checked) throw invalid();

  const set = { password: await bcrypt.hash(newPassword, 10), emailVerified: true };
  // Proving control of the mailbox wins over anything set up on an address that was
  // never verified: if someone pre-registered this email and turned on 2FA with
  // their own authenticator, that 2FA is removed so the real owner is not locked out.
  if (!isEmailVerified(checked.user)) {
    Object.assign(set, { twoFactorEnabled: false, twoFactorSecret: "", twoFactorLastStep: 0, twoFactorFailures: 0, twoFactorLockedUntil: null });
  }
  // Consumed by exactly one request; every existing session is revoked.
  const { filter, update } = consumeUpdate("reset", checked.user._id, checked.hash, { $set: set, $inc: { tokenVersion: 1 } });
  const done = await User.findOneAndUpdate(filter, update, { returnDocument: "after" });
  if (!done) throw invalid();
  // tokenVersion already invalidates them; the rows are removed as well.
  await endAllSessions(done._id);

  res.json({ msg: "Password reset successful. You can now log in." });
});

module.exports = router;
