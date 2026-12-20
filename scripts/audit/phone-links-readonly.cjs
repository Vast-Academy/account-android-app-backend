// READ-ONLY: current phone links vs the owner's profile. Counts only.
const path = require('node:path');
const BACKEND = path.join(__dirname, '../..');
require(path.join(BACKEND, 'node_modules/dotenv')).config({path: path.join(BACKEND, '.env'), quiet: true});
const {MongoClient} = require(require.resolve('mongodb', {paths: [path.join(BACKEND, 'node_modules/mongoose')]}));
(async () => {
  const c = new MongoClient(process.env.MONGODB_URI, {readPreference: 'secondaryPreferred'});
  await c.connect();
  const db = c.db();
  const users = new Map((await db.collection('users').find({}, {projection: {firebaseUid: 1, mobileNormalized: 1, phoneOwnershipState: 1, setupComplete: 1}}).toArray()).map(u => [String(u.firebaseUid), u]));
  const current = await db.collection('phonelinks').find({isCurrent: true}, {projection: {userId: 1, phoneNormalized: 1}}).toArray();
  const r = {currentLinks: current.length, ownerMissing: 0, ownerHasSamePhone: 0, ownerHasNoPhone: 0, ownerHasOtherPhone: 0, ownerNoPhone_states: {}};
  const perPhone = {};
  for (const l of current) {
    perPhone[l.phoneNormalized] = (perPhone[l.phoneNormalized] || 0) + 1;
    const u = users.get(String(l.userId));
    if (!u) { r.ownerMissing++; continue; }
    if (!u.mobileNormalized) { r.ownerHasNoPhone++; const k = (u.phoneOwnershipState || 'unset') + '/setup=' + (u.setupComplete === true); r.ownerNoPhone_states[k] = (r.ownerNoPhone_states[k] || 0) + 1; }
    else if (String(u.mobileNormalized) === String(l.phoneNormalized)) r.ownerHasSamePhone++;
    else r.ownerHasOtherPhone++;
  }
  r.phonesWithTwoCurrentLinks = Object.values(perPhone).filter(n => n > 1).length;
  const usersWithPhoneNoCurrentLink = [...users.values()].filter(u => u.mobileNormalized && !current.some(l => String(l.userId) === String(u.firebaseUid) && String(l.phoneNormalized) === String(u.mobileNormalized))).length;
  r.usersWithPhoneButNoCurrentLink = usersWithPhoneNoCurrentLink;
  console.log(JSON.stringify(r, null, 2));
  await c.close();
})().catch(e => { console.error('AUDIT_FAILED:', e.message); process.exit(1); });
