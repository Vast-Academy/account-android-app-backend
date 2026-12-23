const express = require('express');
const {randomUUID} = require('crypto');
const router = express.Router();
const User = require('../models/User');
const Delivery = require('../models/MessageDelivery');
const MediaBlob = require('../models/MediaBlob');
const {verifyToken} = require('../middleware/authMiddleware');
const {acceptDelivery, advanceStatus, dispatchOne, deliveryPayload, relayReceipt, fail} = require('../services/deliveryService');
const respondError = (res, error) => res.status(error.statusCode || 500).json({
  success: false, message: error.statusCode ? error.message : 'Delivery service unavailable',
});
router.post('/send', verifyToken, async (req, res) => {
  try {
    const senderId = String(req.user.uid);
    const {
      conversationId,
      receiverId,
      messageId,
      messageText,
      timestamp,
      messageType = 'text',
      mediaId = '',
      mediaMimeType = '',
      mediaDurationMs = 0,
      mediaSizeBytes = 0,
      transactionRequestData = '',
    } = req.body || {};
    const normalizedType = ['image', 'voice', 'parchii'].includes(
      String(messageType || '').toLowerCase(),
    )
      ? String(messageType).toLowerCase()
      : 'text';
    const cleanMediaId = typeof mediaId === 'string' ? mediaId.trim() : '';
    const cleanTransactionRequestData =
      typeof transactionRequestData === 'string' ? transactionRequestData.trim() : '';
    const rawText = typeof messageText === 'string' ? messageText.trim() : '';
    const resolvedText =
      rawText ||
      (normalizedType === 'voice'
        ? 'Voice message'
        : normalizedType === 'image'
          ? 'Photo'
          : normalizedType === 'parchii'
            ? 'Parchii'
            : '');
    const isMediaType = normalizedType === 'image' || normalizedType === 'voice';
    const isValidParchiiData = (() => {
      if (normalizedType !== 'parchii') return true;
      if (!cleanTransactionRequestData || cleanTransactionRequestData.length > 16000) {
        return false;
      }
      try {
        const parsed = JSON.parse(cleanTransactionRequestData);
        return Boolean(
          parsed &&
            typeof parsed === 'object' &&
            parsed.kind === 'parchii' &&
            Array.isArray(parsed.items) &&
            parsed.items.length > 0,
        );
      } catch {
        return false;
      }
    })();

    if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > 250 ||
        typeof receiverId !== 'string' || receiverId === senderId ||
        conversationId !== [senderId, receiverId].sort().join('_') ||
        !resolvedText || resolvedText.length > 4000 ||
        (isMediaType && !cleanMediaId) ||
        !isValidParchiiData ||
        !Number.isSafeInteger(Number(timestamp)) || Number(timestamp) <= 0) {
      throw fail(400, 'Invalid message identity, content or timestamp');
    }
    // Independent reads run together; the receiver's token is reused by dispatch.
    const [receiver, sender] = await Promise.all([
      User.findOne({firebaseUid: receiverId}).select('firebaseUid fcmToken').lean(),
      User.findOne({firebaseUid: senderId})
        .select('displayName username mobileNormalized mobile').lean(),
    ]);
    if (!receiver) throw fail(404, 'Receiver not found');
    const payload = {
      type: 'chat_message', messageId, conversationId, senderId, receiverId,
      messageText: resolvedText, messageType: normalizedType,
      mediaId: cleanMediaId,
      mediaMimeType: String(mediaMimeType || ''),
      mediaDurationMs: String(Number(mediaDurationMs) || 0),
      mediaSizeBytes: String(Number(mediaSizeBytes) || 0),
      ...(cleanTransactionRequestData ? {transactionRequestData: cleanTransactionRequestData} : {}),
      timestamp: String(timestamp), senderName: sender?.displayName || sender?.username || 'Contact',
      senderPhone: String(sender?.mobileNormalized || sender?.mobile || ''),
      contactRecordId: String(req.body.contactRecordId || ''), eventId: messageId, notifVersion: 'v3',
    };
    const row = await acceptDelivery({messageId, conversationId, senderId, receiverId,
      messageText: payload.messageText, messageTimestamp: Number(timestamp), kind: 'chat',
      contentKey: `${payload.messageType}:${cleanMediaId || (normalizedType === 'parchii' ? 'parchii' : '')}`, payload});
    const dispatch = {};
    // Await immediate dispatch; a separate durable worker owns retries.
    try {
      await dispatchOne(messageId, {receiverToken: receiver.fcmToken || null, result: dispatch});
    } catch (_) { /* inbox remains durable */ }
    // Client status ranks never move backwards, so a receipt that raced ahead
    // of this response is not overwritten by 'pushed'.
    const status = dispatch.pushed ? 'pushed' : row.status;
    return res.json({success: true, messageId, status,
      durable: true, protocolVersion: 2, queued: !['delivered', 'read'].includes(status)});
  } catch (error) { return respondError(res, error); }
});
router.post('/delivery-receipt', verifyToken, async (req, res) => {
  try {
    const {messageId, status} = req.body || {};
    if (typeof messageId !== 'string') throw fail(400, 'messageId required');
    const row = await advanceStatus(messageId, req.user.uid, status);
    if (row._statusChanged !== false) {
      await relayReceipt(row);
    }
    return res.json({success: true, status: row.status});
  } catch (error) { return respondError(res, error); }
});
router.post('/delivery-receipts/batch', verifyToken, async (req, res) => {
  try {
    const receipts = req.body?.receipts;
    if (!Array.isArray(receipts) || receipts.length === 0 || receipts.length > 50) {
      throw fail(400, '1 to 50 receipts required');
    }
    const senderTokenCache = new Map();
    const results = [];
    for (const item of receipts) {
      const messageId = typeof item?.messageId === 'string' ? item.messageId.trim() : '';
      const status = typeof item?.status === 'string' ? item.status.trim() : '';
      if (!messageId || !['delivered', 'read'].includes(status)) {
        results.push({messageId, status, ok: false, code: 400});
        continue;
      }
      try {
        const row = await advanceStatus(messageId, req.user.uid, status);
        if (row._statusChanged !== false) {
          let senderToken = senderTokenCache.get(row.senderId);
          if (senderToken === undefined) {
            const sender = await User.findOne({firebaseUid: row.senderId}).select('fcmToken').lean();
            senderToken = sender?.fcmToken || null;
            senderTokenCache.set(row.senderId, senderToken);
          }
          await relayReceipt(row, {senderToken});
        }
        results.push({messageId, status: row.status, ok: true, code: 200});
      } catch (err) {
        results.push({messageId, status, ok: false, code: Number(err?.status || 500)});
      }
    }
    return res.json({success: true, results});
  } catch (error) { return respondError(res, error); }
});
// Each pass starts at the oldest unacknowledged row. Late commits are therefore
// recoverable even if an earlier pass already advanced beyond their ObjectId.
router.get('/inbox', verifyToken, async (req, res) => {
  try {
    const after = String(req.query.after || '');
    if (after && !/^[a-f0-9]{24}$/i.test(after)) throw fail(400, 'Invalid cursor');
    const rows = await Delivery.find({receiverId: req.user.uid,
      status: {$in: ['accepted', 'pushed', 'failed']}, ...(after ? {_id: {$gt: after}} : {}),
    }).sort({_id: 1}).limit(101).lean();
    const page = rows.slice(0, 100);
    return res.json({success: true, protocolVersion: 2,
      events: page.map(row => ({messageId: row.messageId, kind: row.kind || 'chat', data: deliveryPayload(row)})),
      nextCursor: rows.length > 100 ? String(page[page.length - 1]._id) : null});
  } catch (error) { return respondError(res, error); }
});
router.post('/statuses', verifyToken, async (req, res) => {
  try {
    const ids = req.body?.messageIds;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string')) {
      throw fail(400, 'At most 100 message IDs required');
    }
    const rows = await Delivery.find({senderId: req.user.uid, messageId: {$in: ids}})
      .select('messageId conversationId status').lean();
    return res.json({success: true, statuses: rows});
  } catch (error) { return respondError(res, error); }
});
router.post('/delete-for-everyone', verifyToken, async (req, res) => {
  try {
    const senderId = String(req.user.uid);
    const {conversationId, receiverId, messageIds} = req.body || {};
    if (typeof receiverId !== 'string' || !receiverId || receiverId === senderId ||
        conversationId !== [senderId, receiverId].sort().join('_') ||
        !Array.isArray(messageIds) || messageIds.length === 0 || messageIds.length > 100 ||
        messageIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 250)) {
      throw fail(400, 'Invalid delete-for-everyone request');
    }
    const cleanIds = [...new Set(messageIds.map(id => id.trim()))];
    const receiver = await User.findOne({firebaseUid: receiverId}).select('firebaseUid fcmToken').lean();
    if (!receiver) throw fail(404, 'Receiver not found');

    // Remove pending chat deliveries and unconsumed media blobs so an offline receiver never receives deleted messages later.
    const pendingRows = await Delivery.find({
      kind: 'chat',
      senderId,
      conversationId,
      messageId: {$in: cleanIds},
    }).select('payload.mediaId').lean();
    const pendingMediaIds = pendingRows
      .map(item => String(item?.payload?.mediaId || '').trim())
      .filter(Boolean);
    if (pendingMediaIds.length > 0) {
      await MediaBlob.deleteMany({senderId, mediaId: {$in: pendingMediaIds}});
    }
    await Delivery.deleteMany({kind: 'chat', senderId, conversationId, messageId: {$in: cleanIds}});

    const eventId = `del_${randomUUID()}`;
    const payload = {
      type: 'chat_delete',
      eventId,
      conversationId,
      senderId,
      receiverId,
      messageIds: JSON.stringify(cleanIds),
      timestamp: String(Date.now()),
    };
    const row = await acceptDelivery({
      messageId: eventId,
      conversationId,
      senderId,
      receiverId,
      messageText: '',
      messageTimestamp: Date.now(),
      kind: 'chat_delete',
      contentKey: 'chat_delete',
      payload,
    });
    const dispatch = {};
    try {
      await dispatchOne(eventId, {receiverToken: receiver.fcmToken || null, result: dispatch});
    } catch (_) { /* inbox remains durable */ }
    return res.json({
      success: true,
      eventId,
      deletedCount: cleanIds.length,
      status: dispatch.pushed ? 'pushed' : row.status,
    });
  } catch (error) { return respondError(res, error); }
});
router.post('/parchii-action', verifyToken, async (req, res) => {
  try {
    const senderId = String(req.user.uid);
    const {
      conversationId,
      receiverId,
      targetMessageId,
      action,
      messageText = '',
      transactionRequestData = '',
      confirmedAt = 0,
      eventId: requestedEventId = '',
    } = req.body || {};
    const cleanAction = action === 'confirm' ? 'confirm' : action === 'edit' ? 'edit' : '';
    const cleanTargetId = typeof targetMessageId === 'string' ? targetMessageId.trim() : '';
    const cleanTransactionRequestData =
      typeof transactionRequestData === 'string' ? transactionRequestData.trim() : '';
    const cleanText = typeof messageText === 'string' ? messageText.trim() : '';

    if (!cleanAction || !cleanTargetId || cleanTargetId.length > 250 ||
        typeof receiverId !== 'string' || !receiverId || receiverId === senderId ||
        conversationId !== [senderId, receiverId].sort().join('_')) {
      throw fail(400, 'Invalid parchii action request');
    }

    if (cleanAction === 'edit') {
      if (!cleanTransactionRequestData || cleanTransactionRequestData.length > 16000) {
        throw fail(400, 'Invalid parchii slip payload');
      }
      let parsed = null;
      try {
        parsed = JSON.parse(cleanTransactionRequestData);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object' || parsed.kind !== 'parchii' ||
          !Array.isArray(parsed.items) || parsed.items.length === 0) {
        throw fail(400, 'Invalid parchii slip payload');
      }
    }

    const receiver = await User.findOne({firebaseUid: receiverId}).select('firebaseUid fcmToken').lean();
    if (!receiver) throw fail(404, 'Receiver not found');

    const eventId =
      typeof requestedEventId === 'string' && requestedEventId.trim() && requestedEventId.length <= 250
        ? requestedEventId.trim()
        : `parchii_${cleanAction}_${randomUUID()}`;
    const now = Date.now();
    const resolvedConfirmedAt = Number(confirmedAt) > 0 ? Number(confirmedAt) : now;
    const payload = {
      type: 'parchii_action',
      action: cleanAction,
      eventId,
      targetMessageId: cleanTargetId,
      conversationId,
      senderId,
      receiverId,
      messageText: cleanText || (cleanAction === 'confirm' ? 'Slip confirmed' : 'Slip updated'),
      ...(cleanTransactionRequestData ? {transactionRequestData: cleanTransactionRequestData} : {}),
      confirmedAt: String(resolvedConfirmedAt),
      timestamp: String(now),
      notifVersion: 'v3',
    };
    const row = await acceptDelivery({
      messageId: eventId,
      conversationId,
      senderId,
      receiverId,
      messageText: payload.messageText,
      messageTimestamp: now,
      kind: 'chat',
      contentKey: `parchii_action:${cleanAction}:${cleanTargetId}`,
      payload,
    });
    const dispatch = {};
    try {
      await dispatchOne(eventId, {receiverToken: receiver.fcmToken || null, result: dispatch});
    } catch (_) { /* inbox remains durable */ }
    const status = dispatch.pushed ? 'pushed' : row.status;
    return res.json({
      success: true,
      eventId,
      status,
      queued: !['delivered', 'read'].includes(status),
    });
  } catch (error) { return respondError(res, error); }
});
// Compatibility endpoint for older installed clients.
router.get('/pending-sync', verifyToken, async (req, res) => {
  try {
    const conversationId = String(req.query.conversationId || '');
    if (!conversationId) throw fail(400, 'conversationId required');
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const rows = await Delivery.find({conversationId, receiverId: req.user.uid,
      status: {$in: ['accepted', 'pushed', 'failed']},
      kind: {$nin: ['ledger', 'chat_delete']}, messageTimestamp: {$gt: Math.max(0, Number(req.query.sinceTimestamp) || 0)},
    }).sort({messageTimestamp: 1, _id: 1}).limit(limit).lean();
    return res.json({success: true, messages: rows.map(row => ({
      ...deliveryPayload(row), receiverId: row.receiverId,
      timestamp: row.messageTimestamp, status: row.status,
    })), count: rows.length, conversationId});
  } catch (error) { return respondError(res, error); }
});
module.exports = router;
