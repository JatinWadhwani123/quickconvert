const crypto = require("crypto");
const express = require("express");
const mongoose = require("mongoose");
const { z } = require("zod");

const env = require("../config/env");
const Team = require("../models/team");
const authMiddleware = require("../middleware/authMiddleware");
const { sha256 } = require("../utils/tokens");
const { badRequest, forbidden, notFound } = require("../utils/httpError");

const router = express.Router();

const MAX_PENDING_INVITES = 50;
const objectId = z.string().refine(mongoose.isValidObjectId, "Invalid team.");

function parse(schema, body) {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw badRequest(result.error.issues[0]?.message || "Invalid request fields.", "VALIDATION_FAILED");
  return result.data;
}

function publicTeam(team) {
  return {
    _id: team._id,
    name: team.name,
    owner: team.owner,
    members: team.members,
    pendingInvites: team.invites.filter(invite => invite.expiresAt > new Date()).length,
    createdAt: team.createdAt
  };
}

router.post("/create", authMiddleware, async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(2, "Team name needs at least 2 characters.").max(80) }), req.body);
  const team = await Team.create({ name: body.name, owner: req.user.id, members: [req.user.id] });
  res.status(201).json(publicTeam(team));
});

router.get("/my", authMiddleware, async (req, res) => {
  const teams = await Team.find({ members: req.user.id }).sort({ updatedAt: -1 });
  res.json(teams.map(publicTeam));
});

router.post("/invite", authMiddleware, async (req, res) => {
  const body = parse(z.object({ teamId: objectId, email: z.string().trim().toLowerCase().pipe(z.email()) }), req.body);
  const team = await Team.findById(body.teamId);
  if (!team) throw notFound("Team not found.");
  if (String(team.owner) !== req.user.id) throw forbidden("Only the team owner can invite members.");

  const now = new Date();
  team.invites = team.invites.filter(invite => invite.expiresAt > now);
  if (team.invites.length >= MAX_PENDING_INVITES) throw badRequest("Too many pending invites. Wait for some to be used or expire.", "TOO_MANY_INVITES");

  // Only a hash is stored; the raw token exists only in the link.
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  team.invites.push({ email: body.email, token: sha256(token), expiresAt });
  await team.save();

  res.json({ inviteLink: `${env.SITE_URL}/join-team?token=${token}`, email: body.email, expiresAt });
});

router.post("/join", authMiddleware, async (req, res) => {
  const body = parse(z.object({ token: z.string().regex(/^[a-f0-9]{64}$/, "Invite link is invalid.") }), req.body);
  const hashed = sha256(body.token);
  // Invites created before hashing stored the raw token; accept both.
  const team = await Team.findOne({ "invites.token": { $in: [hashed, body.token] } });
  if (!team) throw badRequest("This invite link is invalid or was already used.", "INVALID_INVITE");

  const invite = team.invites.find(item => item.token === hashed || item.token === body.token);
  if (!invite || invite.expiresAt < new Date()) {
    if (invite) await Team.updateOne({ _id: team._id }, { $pull: { invites: { token: invite.token } } });
    throw badRequest("This invite link has expired. Ask the team owner for a new one.", "INVITE_EXPIRED");
  }

  // The invite is for one address: a forwarded link cannot be used by someone else.
  // The message does not reveal which address the invite was for.
  if (invite.email && invite.email !== req.account.email) {
    throw forbidden("This invite was sent to a different email address. Log in with the invited account to join.", "INVITE_EMAIL_MISMATCH");
  }
  // Binding an invite to an email only means something if the account has proven
  // it owns that mailbox (otherwise anyone could register the invited address).
  if (!req.account.isEmailVerified()) {
    throw forbidden("Verify your email address to join this team. Open your dashboard, choose “Verify email”, then use the invite link again.", "EMAIL_NOT_VERIFIED");
  }

  // One atomic update: the invite is consumed by exactly one request (parallel
  // clicks cannot use it twice) and the member is added at most once.
  const joined = await Team.findOneAndUpdate(
    { _id: team._id, invites: { $elemMatch: { token: invite.token, expiresAt: { $gt: new Date() } } } },
    { $pull: { invites: { token: invite.token } }, $addToSet: { members: req.account._id } },
    { returnDocument: "after" }
  );
  if (!joined) throw badRequest("This invite link is invalid or was already used.", "INVALID_INVITE");

  res.json({ msg: `You joined ${team.name}.`, teamId: team._id });
});

module.exports = router;
