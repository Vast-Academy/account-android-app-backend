const express = require('express');
const router = express.Router();
const User = require('../models/User');
const PhoneLink = require('../models/PhoneLink');
const { verifyToken } = require('../middleware/authMiddleware');
const {
  buildBootstrapPayload,
  buildCanonicalUser,
} = require('../services/canonicalUser');
const {
  applyInstalledTokenState,
  releaseExpiredPhoneOwnerships,
  PHONE_RECLAIM_GRACE_MINUTES,
  detachTokenFromOtherUsers,
} = require('../services/fcmTokenState');

const normalizePhoneForLookup = value => {
  if (!value) return '';
  const digits = String(value).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 10) return digits.slice(-10);
  if (digits.length < 8) return '';
  return digits;
};

const normalizeFullPhone = value => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  return value?.startsWith('+') ? `+${digits}` : digits;
};

const generateSearchTerms = userData => {
  const terms = [];
  if (userData.username) {
    terms.push(String(userData.username).toLowerCase());
  }
  if (userData.displayName) {
    terms.push(...String(userData.displayName).toLowerCase().split(' ').filter(Boolean));
  }
  if (userData.mobileNormalized) {
    terms.push(String(userData.mobileNormalized));
  }
  if (userData.mobile) {
    terms.push(String(userData.mobile));
  }
  return [...new Set(terms.filter(Boolean))];
};

const syncPhoneLinks = async (userId, nextFullPhone, prevNormalized = '') => {
  const nextNormalized = normalizePhoneForLookup(nextFullPhone);
  const now = new Date();

  if (prevNormalized && prevNormalized !== nextNormalized) {
    await PhoneLink.updateMany(
      { userId: String(userId), phoneNormalized: prevNormalized, isCurrent: true },
      { $set: { isCurrent: false, validTo: now } },
    );
  }

  if (!nextNormalized) {
    return '';
  }

  const existing = await PhoneLink.findOne({
    userId: String(userId),
    phoneNormalized: nextNormalized,
    isCurrent: true,
  });

  if (!existing) {
    await PhoneLink.create({
      userId: String(userId),
      phoneNormalized: nextNormalized,
      fullPhone: normalizeFullPhone(nextFullPhone),
      isCurrent: true,
      validFrom: now,
      validTo: null,
    });
  }

  return nextNormalized;
};

const isPhoneTaken = async (normalizedPhone, excludeFirebaseUid = '') => {
  if (!normalizedPhone) {
    return false;
  }

  await releaseExpiredPhoneOwnerships({ normalizedPhones: [normalizedPhone] });

  const active = await PhoneLink.findOne({
    phoneNormalized: normalizedPhone,
    isCurrent: true,
    ...(excludeFirebaseUid ? { userId: { $ne: String(excludeFirebaseUid) } } : {}),
  }).lean();

  if (active) {
    const activeOwner = await User.findOne({
      firebaseUid: String(active.userId || ''),
    })
      .select('firebaseUid')
      .lean();

    if (activeOwner) {
      return true;
    }

    await PhoneLink.updateMany(
      {
        phoneNormalized: normalizedPhone,
        isCurrent: true,
        userId: String(active.userId || ''),
      },
      { $set: { isCurrent: false, validTo: new Date() } },
    );
  }

  const fallback = await User.findOne({
    mobileNormalized: normalizedPhone,
    ...(excludeFirebaseUid ? { firebaseUid: { $ne: String(excludeFirebaseUid) } } : {}),
  }).lean();

  return Boolean(fallback);
};

router.post('/sync-profile', verifyToken, async (req, res) => {
  try {
    const firebaseUid = req.user.uid;
    const {
      username,
      displayName,
      mobile,
      email,
      photoURL,
      fcmToken,
      searchableTerms,
      privacy,
    } = req.body || {};

    const incomingUsername = String(username || '').trim().toLowerCase();
    if (incomingUsername && !/^[a-zA-Z0-9._-]+$/.test(incomingUsername)) {
      return res.status(400).json({
        success: false,
        message: 'Username can only contain letters, numbers, dots, hyphens, and underscores',
      });
    }

    const [existingProfile, existingUsernameOwner] = await Promise.all([
      User.findOne({ firebaseUid }).lean(),
      incomingUsername ? User.findOne({ username: incomingUsername }).select('firebaseUid').lean() : null,
    ]);
    let user = existingProfile;

    if (incomingUsername) {
      if (existingUsernameOwner && existingUsernameOwner.firebaseUid !== firebaseUid) {
        return res.status(400).json({ success: false, message: 'Username already taken' });
      }

      if (user?.username && String(user.username).toLowerCase() !== incomingUsername) {
        return res.status(409).json({ success: false, message: 'Username cannot be changed once set' });
      }
    }

    const prevNormalized = String(user?.mobileNormalized || '');
    const nextFullPhone = mobile ? normalizeFullPhone(mobile) : String(user?.mobile || '');
    const nextNormalized = normalizePhoneForLookup(nextFullPhone);

    if (nextNormalized && nextNormalized !== prevNormalized) {
      const taken = await isPhoneTaken(nextNormalized, firebaseUid);
      if (taken) {
        return res.status(409).json({ success: false, message: 'Phone number already taken' });
      }
    }

    const normalizedEmail = email !== undefined ? String(email || '').trim().toLowerCase() : undefined;
    const update = {
      displayName,
      mobile: nextFullPhone || undefined,
      mobileNormalized: nextNormalized || undefined,
      phoneOwnershipState: nextNormalized ? 'active' : 'released',
      phoneReclaimMarkedAt: null,
      phoneReleaseAfter: null,
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
      photoURL,
      privacy: privacy || user?.privacy || {
        phoneNumberVisible: true,
        lastSeenVisible: true,
        profilePhotoVisible: true,
      },
      lastOnline: new Date(),
    };
    const profileToken = String(fcmToken || '').trim();
    if (profileToken) {
      const detached = await detachTokenFromOtherUsers(profileToken, firebaseUid, {
        reason: 'token_reassigned_sync_profile',
      });
      if (detached.modifiedCount > 0) {
        console.log('[TOKEN_OWNERSHIP][REASSIGNED_SYNC_PROFILE]', {
          ownerUid: firebaseUid,
          detachedCount: detached.modifiedCount,
          tokenSuffix: profileToken.slice(-8),
        });
      }
      update.fcmToken = profileToken;
      update.appInstallState = 'installed';
      update.fcmTokenStatus = 'ok';
      update.fcmTokenLastError = null;
      update.lastTokenSeenAt = new Date();
      update.fcmTokenUpdatedAt = new Date();
      update.lastAuditResult = 'token_sync_profile';
    }

    if (incomingUsername && !user?.username) {
      update.username = incomingUsername;
    }

    update.searchableTerms = searchableTerms || generateSearchTerms({ ...(user || {}), ...update });

    user = await User.findOneAndUpdate(
      { firebaseUid },
      { $set: update },
      { new: true, upsert: true }
    );

    await syncPhoneLinks(firebaseUid, nextFullPhone, prevNormalized);

    return res.status(200).json({
      success: true,
      message: 'Profile synced successfully',
      user: buildCanonicalUser(user, {
        includeMongoId: true,
        includeEmail: true,
        includePrivatePhone: true,
      }),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to sync profile', error: error.message });
  }
});

// Finds one person by their FULL username (optional leading @) or FULL email.
// No partial matching, so the user list cannot be browsed; email and phone are
// never returned (whoever searched by email already knows it).
router.post('/search', verifyToken, async (req, res) => {
  try {
    const raw = String(req.body?.query || '').trim().toLowerCase();
    const query = raw.startsWith('@') ? raw.slice(1) : raw;
    if (!query) {
      return res.status(400).json({ success: false, message: 'query parameter is required and must be a non-empty string' });
    }

    const filter = query.includes('@') ? { email: query } : { username: query };
    const users = await User.find(filter)
      .select('firebaseUid username displayName photoURL occupation privacy appInstallState')
      .limit(1)
      .lean();

    const sanitizedUsers = users
      .filter(user => user.firebaseUid !== req.user.uid)
      .map(user => ({
        id: user._id,
        firebaseUid: user.firebaseUid,
        username: user.username,
        displayName: user.displayName,
        photoURL: user.privacy?.profilePhotoVisible === false ? null : user.photoURL,
        occupation: user.occupation || null,
        appInstallState: user.appInstallState || 'installed',
      }));

    return res.status(200).json({ success: true, users: sanitizedUsers });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/update-fcm-token', verifyToken, async (req, res) => {
  try {
    const {
      fcmToken,
      platform,
      appVersion,
      deviceId,
      reason,
      errorCode,
      errorMessage,
    } = req.body || {};
    const userId = req.user?.uid;

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId (from token) is required' });
    }

    const user = await User.findOne({ firebaseUid: userId });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const nextToken = String(fcmToken || '').trim();
    if (!nextToken) {
      user.fcmTokenStatus = 'error';
      user.fcmTokenLastError = String(
        errorMessage || errorCode || reason || 'token_missing',
      ).slice(0, 300);
      user.lastOnline = new Date();
      await user.save();

      return res.status(400).json({
        success: false,
        message: 'fcmToken is required',
      });
    }

    const detached = await detachTokenFromOtherUsers(nextToken, userId, {
      reason: 'token_reassigned',
    });
    if (detached.modifiedCount > 0) {
      console.log('[TOKEN_OWNERSHIP][REASSIGNED]', {
        ownerUid: userId,
        detachedCount: detached.modifiedCount,
        tokenSuffix: nextToken.slice(-8),
      });
    }

    applyInstalledTokenState(user, {
      token: nextToken,
      platform,
      deviceId,
      appVersion,
      seenAt: new Date(),
    });
    user.lastOnline = new Date();
    user.isOnline = true;
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'FCM token updated successfully',
      tokenUpdatedAt: user.fcmTokenUpdatedAt,
      detachedCount: detached.modifiedCount,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/token-health', verifyToken, async (req, res) => {
  try {
    const userId = req.user?.uid;
    const user = await User.findOne({ firebaseUid: userId }).select(
      'firebaseUid fcmToken fcmTokenUpdatedAt lastTokenSeenAt lastAuditAt lastAuditResult appInstallState fcmTokenStatus fcmTokenLastError fcmTokenPlatform fcmTokenDeviceId fcmTokenAppVersion phoneOwnershipState phoneReclaimMarkedAt phoneReleaseAfter mobile mobileNormalized',
    );

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const token = String(user.fcmToken || '');
    const tokenSuffix = token ? token.slice(-8) : '';

    return res.status(200).json({
      success: true,
      health: {
        userId: user.firebaseUid || null,
        hasToken: !!token,
        tokenSuffix,
        tokenLength: token ? token.length : 0,
        updatedAt: user.fcmTokenUpdatedAt || null,
        lastTokenSeenAt: user.lastTokenSeenAt || null,
        lastAuditAt: user.lastAuditAt || null,
        lastAuditResult: user.lastAuditResult || null,
        appInstallState: user.appInstallState || 'installed',
        phoneOwnershipState: user.phoneOwnershipState || (user.mobileNormalized || user.mobile ? 'active' : 'released'),
        phoneReclaimMarkedAt: user.phoneReclaimMarkedAt || null,
        phoneReleaseAfter: user.phoneReleaseAfter || null,
        reclaimGraceMinutes: PHONE_RECLAIM_GRACE_MINUTES,
        status: user.fcmTokenStatus || 'unknown',
        lastError: user.fcmTokenLastError || null,
        platform: user.fcmTokenPlatform || null,
        deviceId: user.fcmTokenDeviceId || null,
        appVersion: user.fcmTokenAppVersion || null,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/:userId/install-status', verifyToken, async (req, res) => {
  try {
    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' });
    }

    const user = await User.findOne({ firebaseUid: userId })
      .select('firebaseUid fcmToken appInstallState')
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.status(200).json({
      success: true,
      userId: user.firebaseUid,
      appInstallState: user.appInstallState || 'installed',
      hasToken: !!user.fcmToken,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/bootstrap', verifyToken, async (req, res) => {
  try {
    const user = await User.findOne({ firebaseUid: req.user.uid });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    return res.status(200).json(buildBootstrapPayload(user));
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch user', error: error.message });
  }
});

module.exports = router;
