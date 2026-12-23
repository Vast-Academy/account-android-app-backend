const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { verifyToken } = require('../middleware/authMiddleware');
const {
  acceptDelivery,
  dispatchOne,
  eventKey,
} = require('../services/deliveryService');

const normalizeOp = (value) => {
  return value === 'delete' || value === 'update' ? value : 'create';
};

const normalizeEntryType = (value) => {
  return value === 'get' ? 'get' : 'paid';
};

const normalizeAmount = (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.abs(parsed);
};

const normalizeEditHistoryJson = (value) => {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.trim()
    ? (() => {
        try {
          const parsed = JSON.parse(value);
          return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
          return [];
        }
      })()
    : [];

  const cleaned = rawList
    .map(item => Number(item))
    .filter(item => Number.isFinite(item) && item >= 0)
    .slice(-10);

  return cleaned.length > 0 ? JSON.stringify(cleaned) : '';
};

const isMongoObjectId = value => /^[a-f\d]{24}$/i.test(String(value || ''));

// POST /api/ledger/sync
router.post('/sync', verifyToken, async (req, res) => {
  try {
    const sourceUserId = req.user?.uid;
    const {
      peerUserId,
      op,
      originTxnId,
      amount,
      note,
      timestamp,
      idempotencyKey,
      version,
      type,
      entryType,
      contactRecordId,
      editHistory,
      editHistoryJson,
      parchiiData,
      mediaId,
      mediaMimeType,
    } = req.body || {};

    if (!sourceUserId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized user',
      });
    }

    if (!peerUserId || !originTxnId) {
      return res.status(400).json({
        success: false,
        message: 'peerUserId and originTxnId are required',
      });
    }

    const opValue = normalizeOp(op);
    const entryTypeValue = normalizeEntryType(entryType || type);
    const amountValue = normalizeAmount(amount);
    const normalizedEditHistoryJson = normalizeEditHistoryJson(
      editHistoryJson || editHistory
    );

    if (opValue === 'create' && amountValue <= 0) {
      return res.status(400).json({
        success: false,
        message: 'amount must be greater than 0 for create operation',
      });
    }

    const peerLookup = String(peerUserId || '').trim();
    const receiverSelect = 'firebaseUid fcmToken username displayName';
    const senderPromise = User.findOne({ firebaseUid: String(sourceUserId) })
      .select('displayName username mobile mobileNormalized')
      .lean();

    // Step 1: Try username lookup first (new approach)
    let receiver = await User.findOne({ username: peerLookup.toLowerCase() })
      .select(receiverSelect)
      .lean();

    // Step 2: Fallback to firebaseUid (for legacy queued events)
    if (!receiver) {
      console.log('🔍 [LEDGER] Username lookup failed, trying firebaseUid:', peerLookup);
      receiver = await User.findOne({ firebaseUid: peerLookup })
        .select(receiverSelect)
        .lean();
    }

    // Step 3: Fallback to MongoDB _id (if valid ObjectID)
    if (!receiver && isMongoObjectId(peerLookup)) {
      console.log('🔍 [LEDGER] FirebaseUid lookup failed, trying MongoDB ID:', peerLookup);
      try {
        receiver = await User.findOne({ _id: peerLookup })
          .select(receiverSelect)
          .lean();
      } catch (e) {
        console.log('🔍 [LEDGER] MongoDB ID lookup also failed');
      }
    }

    if (!receiver) {
      await senderPromise.catch(() => null);
      console.error('❌ [LEDGER] Receiver not found:', peerLookup);
      return res.status(404).json({
        success: false,
        message: 'Receiver not found',
      });
    }

    const receiverId = String(receiver.firebaseUid || '').trim();
    if (!receiverId) {
      await senderPromise.catch(() => null);
      return res.status(404).json({
        success: false,
        message: 'Receiver not found',
      });
    }

    const sender = await senderPromise;

    const senderTitle = String(sender?.displayName || sender?.username || 'Contact');
    const sourceUserPhone = String(
      sender?.mobileNormalized || sender?.mobile || ''
    ).trim();
    const resolvedTimestamp = Number(timestamp || Date.now()) || Date.now();
    const resolvedIdempotencyKey = String(
      idempotencyKey || `ledger:${String(sourceUserId)}:${String(originTxnId)}:${String(opValue)}`
    );
    const messageId = eventKey(String(sourceUserId), resolvedIdempotencyKey);
    const conversationId = [String(sourceUserId), receiverId].sort().join('_');

    const eventData = {
      type: 'ledger_event',
      op: String(opValue),
      originTxnId: String(originTxnId),
      sourceUserId: String(sourceUserId),
      sourceUserName: senderTitle,
      sourceUserPhone,
      peerUserId: String(peerUserId),
      receiverId,
      entryType: String(entryTypeValue),
      amount: String(amountValue),
      note: String(note || ''),
      editHistory: String(normalizedEditHistoryJson || ''),
      editHistoryJson: String(normalizedEditHistoryJson || ''),
      timestamp: String(resolvedTimestamp),
      idempotencyKey: resolvedIdempotencyKey,
      version: String(Number(version || 1)),
      contactRecordId: String(contactRecordId || ''),
      eventId: messageId,
      notifVersion: 'v3',
      syncMode: String(req.body?.syncMode || ''),
      mediaId: String(mediaId || '').trim(),
      mediaMimeType: String(mediaMimeType || '').trim(),
      parchiiData:
        typeof parchiiData === 'string' && parchiiData.trim().length <= 16000
          ? parchiiData.trim()
          : '',
    };

    const amountLabel = 'Rs ' + Number(amountValue).toLocaleString('en-IN');
    const noteText = String(note || '').trim();
    const bodyText = noteText
      ? `${senderTitle} recorded ${amountLabel} (${entryTypeValue}) - ${noteText}`
      : `${senderTitle} recorded ${amountLabel} (${entryTypeValue})`;

    await acceptDelivery({
      messageId,
      conversationId,
      senderId: String(sourceUserId),
      receiverId,
      messageText: bodyText,
      messageTimestamp: resolvedTimestamp,
      kind: 'ledger',
      contentKey: `${opValue}:${entryTypeValue}`,
      payload: eventData,
    });

    const dispatch = {};
    try {
      await dispatchOne(messageId, {
        receiverToken: receiver.fcmToken || null,
        result: dispatch,
      });
    } catch (_) {
      // Inbox remains durable for /api/messages/inbox recovery.
    }

    const delivered = Boolean(dispatch.pushed);
    return res.status(200).json({
      success: true,
      delivered,
      queued: !delivered,
      durable: true,
      eventId: messageId,
    });
  } catch (error) {
    console.error('Ledger sync error:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      error: error.message,
      message: error.statusCode ? error.message : 'Ledger sync failed',
    });
  }
});

module.exports = router;
