const express = require('express');
const router = express.Router();
const MediaBlob = require('../models/MediaBlob');
const {verifyToken} = require('../middleware/authMiddleware');

const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 1200 * 1024; // 1.2 MB raw cap (safely under Vercel 4.5 MB JSON limit)
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'audio/ogg',
  'audio/mp4',
  'audio/aac',
]);

// POST /api/media/upload
router.post('/upload', verifyToken, async (req, res) => {
  try {
    const senderId = String(req.user?.uid || '').trim();
    const {mediaId, receiverId, conversationId = '', mimeType, base64Data} = req.body || {};

    if (!senderId) {
      return res.status(401).json({success: false, message: 'Unauthorized'});
    }
    if (
      typeof mediaId !== 'string' ||
      !mediaId.trim() ||
      mediaId.length > 160 ||
      typeof receiverId !== 'string' ||
      !receiverId.trim() ||
      receiverId === senderId ||
      typeof base64Data !== 'string' ||
      !base64Data.trim()
    ) {
      return res.status(400).json({success: false, message: 'Invalid media upload payload'});
    }

    const normalizedMime = String(mimeType || 'application/octet-stream').toLowerCase().trim();
    if (!ALLOWED_MIME_TYPES.has(normalizedMime)) {
      return res.status(400).json({success: false, message: 'Unsupported media mimeType'});
    }

    const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) {
      return res.status(413).json({
        success: false,
        message: `Media size must be between 1 byte and ${MAX_MEDIA_BYTES} bytes`,
      });
    }

    const cleanMediaId = mediaId.trim();
    const expiresAt = new Date(Date.now() + FIVE_DAYS_MS);
    let doc;
    try {
      doc = await MediaBlob.findOneAndUpdate(
        {mediaId: cleanMediaId},
        {
          $setOnInsert: {
            mediaId: cleanMediaId,
            senderId,
            receiverId: receiverId.trim(),
            conversationId: String(conversationId || '').trim(),
            mimeType: normalizedMime,
            sizeBytes: buffer.length,
            data: buffer,
            expiresAt,
          },
        },
        {upsert: true, new: true, runValidators: true},
      ).select('mediaId senderId receiverId sizeBytes mimeType');
    } catch (error) {
      if (error.code !== 11000) throw error;
      doc = await MediaBlob.findOne({mediaId: cleanMediaId}).select(
        'mediaId senderId receiverId sizeBytes mimeType',
      );
    }

    if (!doc || doc.senderId !== senderId) {
      return res.status(409).json({success: false, message: 'Media ID conflict'});
    }

    return res.json({
      success: true,
      mediaId: doc.mediaId,
      sizeBytes: doc.sizeBytes,
      mimeType: doc.mimeType,
    });
  } catch (error) {
    console.error('Media upload error:', error.message);
    return res.status(500).json({success: false, message: 'Media upload failed'});
  }
});

// GET /api/media/:mediaId (streams raw binary, saving 33% base64 overhead)
router.get('/:mediaId', verifyToken, async (req, res) => {
  try {
    const uid = String(req.user?.uid || '').trim();
    const mediaId = String(req.params.mediaId || '').trim();
    if (!uid || !mediaId) {
      return res.status(400).json({success: false, message: 'Invalid media request'});
    }

    const blob = await MediaBlob.findOne({mediaId}).lean();
    if (!blob) {
      return res.status(404).json({success: false, message: 'Media expired or already deleted'});
    }
    if (blob.receiverId !== uid && blob.senderId !== uid) {
      return res.status(403).json({success: false, message: 'Forbidden'});
    }

    const binary = Buffer.isBuffer(blob.data)
      ? blob.data
      : Buffer.from(blob.data?.buffer || blob.data || []);

    res.set('Content-Type', blob.mimeType || 'application/octet-stream');
    res.set('Content-Length', String(binary.length));
    res.set('Cache-Control', 'no-store');
    return res.send(binary);
  } catch (error) {
    console.error('Media download error:', error.message);
    return res.status(500).json({success: false, message: 'Media download failed'});
  }
});

// POST /api/media/:mediaId/ack (immediate deletion once receiver saves locally)
router.post('/:mediaId/ack', verifyToken, async (req, res) => {
  try {
    const uid = String(req.user?.uid || '').trim();
    const mediaId = String(req.params.mediaId || '').trim();
    if (!uid || !mediaId) {
      return res.status(400).json({success: false, message: 'Invalid media ack request'});
    }

    const result = await MediaBlob.deleteOne({mediaId, receiverId: uid});
    return res.json({
      success: true,
      deleted: result.deletedCount > 0,
    });
  } catch (error) {
    console.error('Media ack error:', error.message);
    return res.status(500).json({success: false, message: 'Media ack failed'});
  }
});

module.exports = router;
