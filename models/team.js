const mongoose = require("mongoose");

const teamSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },

  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },

  members: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    }
  ],

  invites: [
    {
      email: {
        type: String,
        lowercase: true,
        trim: true
      },
      token: String,
      expiresAt: Date
    }
  ]
}, { timestamps: true });

// Queries: teams by member (dashboard), by owner (account deletion), by invite hash (join).
teamSchema.index({ members: 1 });
teamSchema.index({ owner: 1 });
teamSchema.index({ "invites.token": 1 });

module.exports = mongoose.model("Team", teamSchema);
