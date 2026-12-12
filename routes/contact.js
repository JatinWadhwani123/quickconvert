const express = require("express");
const { z } = require("zod");

const env = require("../config/env");
const { sendMail, escapeHtml } = require("../utils/mailer");
const { badRequest, unavailable } = require("../utils/httpError");

const router = express.Router();

const contactSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  subject: z.string().trim().min(1).max(120).transform(value => value.replace(/[\r\n]+/g, " ")),
  message: z.string().trim().min(1).max(4000)
});

router.post("/", async (req, res) => {
  const parsed = contactSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw badRequest("Please fill in your name, a valid email, a subject and a message.", "VALIDATION_FAILED");
  if (!env.contactRecipient) throw unavailable("The contact form is not configured.", "MAIL_NOT_CONFIGURED");

  const { name, email, subject, message } = parsed.data;
  await sendMail({
    to: env.contactRecipient,
    replyTo: email,
    subject: `Contact Form: ${subject}`,
    fromName: "QuickConvert Contact",
    html: `
      <h2>New contact message</h2>
      <p><b>Name:</b> ${escapeHtml(name)}</p>
      <p><b>Email:</b> ${escapeHtml(email)}</p>
      <p><b>Subject:</b> ${escapeHtml(subject)}</p>
      <p><b>Message:</b></p>
      <p style="white-space:pre-wrap">${escapeHtml(message)}</p>
    `
  });

  res.json({ success: true });
});

module.exports = router;
