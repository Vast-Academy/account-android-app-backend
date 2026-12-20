// READ-ONLY production audit for the identity/phone plan. Counts only: no names,
// phones, emails or uids are printed. No models are loaded (avoids autoIndex writes).
// Only find/count/aggregate are used; no $out/$merge.
const path = require('node:path');
const BACKEND = path.join(__dirname, '../..');
require(path.join(BACKEND, 'node_modules/dotenv')).config({path: path.join(BACKEND, '.env')});
const {MongoClient} = require(require.resolve('mongodb', {paths: [path.join(BACKEND, 'node_modules/mongoose')]}));

const DAY = 86400000;
const bucket = d => {
  if (!d) return 'never';
  const days = (Date.now() - new Date(d).getTime()) / DAY;
  if (days < 7) return '<7d';
  if (days < 30) return '7-30d';
  if (days < 90) return '30-90d';
  if (days < 180) return '90-180d';
  return '>180d';
};
const tally = (rows, fn) => rows.reduce((m, r) => { const k = String(fn(r)); m[k] = (m[k] || 0) + 1; return m; }, {});

(async () => {
  const client = new MongoClient(process.env.MONGODB_URI, {readPreference: 'secondaryPreferred'});
  await client.connect();
  const db = client.db();
  const names = (await db.listCollections({}, {nameOnly: true}).toArray()).map(c => c.name).sort();
  console.log('collections:', names.join(', '));

  const users = await db.collection('users').find({}, {projection: {
    firebaseUid: 1, mobileNormalized: 1, setupComplete: 1, username: 1, appInstallState: 1,
    phoneOwnershipState: 1, lastAuditResult: 1, fcmTokenStatus: 1, fcmToken: 1,
    fcmTokenAppVersion: 1, lastLogin: 1, lastTokenSeenAt: 1, createdAt: 1,
  }}).toArray();
  const links = await db.collection('phonelinks').find({}, {projection: {
    userId: 1, phoneNormalized: 1, isCurrent: 1, validFrom: 1, validTo: 1,
  }}).toArray();
  const claims = names.includes('phoneclaims')
    ? await db.collection('phoneclaims').find({}, {projection: {status: 1}}).toArray() : [];

  const out = {};
  out.usersTotal = users.length;
  out.setupComplete = tally(users, u => u.setupComplete === true);
  out.hasUsername = tally(users, u => Boolean(u.username));
  out.hasPhone = tally(users, u => Boolean(u.mobileNormalized));
  out.phoneOwnershipState = tally(users, u => u.phoneOwnershipState || 'unset');
  out.appInstallState = tally(users, u => u.appInstallState || 'unset');
  out.lastAuditResult = tally(users, u => u.lastAuditResult || 'unset');
  out.hasFcmToken = tally(users, u => Boolean(u.fcmToken));
  out.appVersion_usersWithToken = tally(users.filter(u => u.fcmToken), u => u.fcmTokenAppVersion || 'unknown');
  out.appVersion_allUsers = tally(users, u => u.fcmTokenAppVersion || 'unknown');
  out.lastLoginAge = tally(users, u => bucket(u.lastLogin));
  out.lastTokenSeenAge = tally(users, u => bucket(u.lastTokenSeenAt));

  const released = users.filter(u => u.phoneOwnershipState === 'released' && !u.mobileNormalized);
  out.released_noPhone = released.length;
  out.released_noPhone_setupFalse = released.filter(u => u.setupComplete !== true).length;
  out.released_byAudit = tally(released, u => u.lastAuditResult || 'unset');
  out.released_butInstalledNow = released.filter(u => u.appInstallState === 'installed' && u.fcmToken).length;
  out.reclaimable_pending = users.filter(u => u.phoneOwnershipState === 'reclaimable').length;

  // Backup is blocked when setup is not complete (app gate setupComplete + username).
  out.backupBlocked_setupFalse = users.filter(u => u.setupComplete !== true || !u.username).length;
  // Ledger events are dropped (not saved) when the receiver has no token.
  out.noToken_ledgerEventsWouldBeLost = users.filter(u => !u.fcmToken).length;

  // Phone history.
  out.phoneLinks = {total: links.length, current: links.filter(l => l.isCurrent).length,
    historical: links.filter(l => !l.isCurrent).length};
  const ownersByPhone = new Map();
  const phonesByUser = new Map();
  for (const l of links) {
    const p = String(l.phoneNormalized || ''), u = String(l.userId || '');
    if (!ownersByPhone.has(p)) ownersByPhone.set(p, new Set());
    ownersByPhone.get(p).add(u);
    if (!phonesByUser.has(u)) phonesByUser.set(u, new Set());
    phonesByUser.get(u).add(p);
  }
  out.numbersUsedByMoreThanOneAccount = [...ownersByPhone.values()].filter(s => s.size > 1).length;
  out.accountsThatHadMoreThanOneNumber = [...phonesByUser.values()].filter(s => s.size > 1).length;

  // For released users: is their last number free now (repairable) or owned by another account?
  const currentOwner = new Map(links.filter(l => l.isCurrent).map(l => [String(l.phoneNormalized), String(l.userId)]));
  const lastHistorical = new Map();
  for (const l of links.filter(x => !x.isCurrent).sort((a, b) => new Date(a.validTo || 0) - new Date(b.validTo || 0))) {
    lastHistorical.set(String(l.userId), String(l.phoneNormalized));
  }
  const repair = {freeNow: 0, ownedByOther: 0, noHistory: 0};
  for (const u of released) {
    const phone = lastHistorical.get(String(u.firebaseUid));
    if (!phone) repair.noHistory += 1;
    else if (currentOwner.has(phone) && currentOwner.get(phone) !== String(u.firebaseUid)) repair.ownedByOther += 1;
    else repair.freeNow += 1;
  }
  out.releasedUsers_lastNumberState = repair;
  out.phoneClaims = tally(claims, c => c.status || 'unset');

  console.log(JSON.stringify(out, null, 2));
  await client.close();
})().catch(e => { console.error('AUDIT_FAILED:', e.message); process.exit(1); });
