const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  firebaseUid: {
    type: String,
    unique: true,
    sparse: true,
    default: null
  },
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  displayName: {
    type: String,
    required: true
  },
  photoURL: {
    type: String,
    default: null
  },
  mobile: {
    type: String,
    default: null
  },
  mobileNormalized: {
    type: String,
    default: null
  },
  gender: {
    type: String,
    enum: ['Male', 'Female', 'Other'],
    default: null
  },
  occupation: {
    type: String,
    default: null
  },
  currencySymbol: {
    type: String,
    default: null
  },
  setupComplete: {
    type: Boolean,
    default: false
  },
  country: {
    type: String,
    default: null
  },
  username: {
    type: String,
    lowercase: true
  },
  fcmToken: {
    type: String,
    default: null
  },
  appInstallState: {
    type: String,
    enum: ['installed', 'uninstalled'],
    default: 'installed'
  },
  phoneOwnershipState: {
    type: String,
    enum: ['active', 'reclaimable', 'released'],
    default: 'released'
  },
  phoneReclaimMarkedAt: {
    type: Date,
    default: null
  },
  phoneReleaseAfter: {
    type: Date,
    default: null
  },
  fcmTokenUpdatedAt: {
    type: Date,
    default: null
  },
  lastTokenSeenAt: {
    type: Date,
    default: null
  },
  lastAuditAt: {
    type: Date,
    default: null
  },
  lastAuditResult: {
    type: String,
    default: null
  },
  fcmTokenStatus: {
    type: String,
    enum: ['unknown', 'ok', 'error'],
    default: 'unknown'
  },
  fcmTokenLastError: {
    type: String,
    default: null
  },
  fcmTokenPlatform: {
    type: String,
    default: null
  },
  fcmTokenDeviceId: {
    type: String,
    default: null
  },
  fcmTokenAppVersion: {
    type: String,
    default: null
  },
  searchableTerms: {
    type: [String],
    default: [],
    index: true
  },
  bio: {
    type: String,
    default: null,
    maxlength: 150
  },
  isOnline: {
    type: Boolean,
    default: false
  },
  lastOnline: {
    type: Date,
    default: null
  },
  privacy: {
    phoneNumberVisible: {
      type: Boolean,
      default: true
    },
    lastSeenVisible: {
      type: Boolean,
      default: true
    },
    profilePhotoVisible: {
      type: Boolean,
      default: true
    }
  },
  googleDriveConnected: {
    type: Boolean,
    default: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  lastLogin: {
    type: Date,
    default: Date.now
  }
});

// Enforce uniqueness only when username is a non-empty string
userSchema.index(
  { username: 1 },
  { unique: true, partialFilterExpression: { username: { $type: 'string', $gt: '' } } }
);

// Enforce uniqueness for active normalized phone values.
userSchema.index(
  { mobileNormalized: 1 },
  { unique: true, partialFilterExpression: { mobileNormalized: { $type: 'string', $gt: '' } } }
);

// Fast token ownership lookup for reassignment/detach flows.
userSchema.index(
  { fcmToken: 1 },
  { partialFilterExpression: { fcmToken: { $type: 'string', $gt: '' } } }
);

// Fast lookup for expired reclaimable phone ownership cleanup.
userSchema.index({ phoneOwnershipState: 1, phoneReleaseAfter: 1 });

module.exports = mongoose.model('User', userSchema);
