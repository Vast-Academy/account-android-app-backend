const mongoose = require('mongoose');

const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;

const mediaBlobSchema = new mongoose.Schema(
  {
    mediaId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    senderId: {
      type: String,
      required: true,
      index: true,
    },
    receiverId: {
      type: String,
      required: true,
      index: true,
    },
    conversationId: {
      type: String,
      default: '',
      index: true,
    },
    mimeType: {
      type: String,
      default: 'application/octet-stream',
    },
    sizeBytes: {
      type: Number,
      default: 0,
    },
    data: {
      type: Buffer,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + FIVE_DAYS_MS),
    },
  },
  {
    timestamps: true,
  },
);

mediaBlobSchema.index({expiresAt: 1}, {expireAfterSeconds: 0});

module.exports = mongoose.model('MediaBlob', mediaBlobSchema);
