// READ-ONLY: count stored delivery rows by status/kind. No content read.
const path = require('node:path');
const B = path.join(__dirname, '../..');
require(path.join(B, 'node_modules/dotenv')).config({path: path.join(B, '.env'), quiet: true});
const {MongoClient} = require(require.resolve('mongodb', {paths: [path.join(B, 'node_modules/mongoose')]}));
(async () => {
  const c = new MongoClient(process.env.MONGODB_URI, {readPreference: 'secondaryPreferred'});
  await c.connect();
  const col = c.db().collection('messagedeliveries');
  const rows = await col.aggregate([{$group: {_id: {status: '$status', kind: {$ifNull: ['$kind', 'chat']}}, n: {$sum: 1},
    oldest: {$min: '$createdAt'}, withExpiry: {$sum: {$cond: [{$ifNull: ['$expiresAt', false]}, 1, 0]}}}}]).toArray();
  rows.sort((a, b) => b.n - a.n).forEach(r => console.log(r._id.kind, r._id.status, 'count=' + r.n,
    'oldest=' + (r.oldest ? new Date(r.oldest).toISOString().slice(0, 10) : '-'), 'withExpiry=' + r.withExpiry));
  await c.close();
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
