// Run: node --test tests/identity-security.node.cjs
// app.md items 24 (complete-setup needs the caller's own token) and 20 (search finds
// one person by full username or full email and never leaks email/phone).
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {MongoMemoryServer} = require('mongodb-memory-server');
const mongoose = require('mongoose');

const firebasePath = require.resolve('../config/firebase');
require.cache[firebasePath] = {id: firebasePath, filename: firebasePath, loaded: true,
  exports: {messaging: () => ({send: async () => 'push-id'}),
    auth: () => ({verifyIdToken: async token => ({uid: token})})}};
// bcrypt's native binding is not built on dev machines; hashing itself is not under test.
const bcryptPath = require.resolve('bcrypt');
require.cache[bcryptPath] = {id: bcryptPath, filename: bcryptPath, loaded: true,
  exports: {hash: async value => `hashed:${value}`, compare: async (value, hash) => hash === `hashed:${value}`}};
const User = require('../models/User');

let mongo;
let server;
let base;
const call = (path, {token, body} = {}) => fetch(base + path, {
  method: 'POST',
  headers: {'Content-Type': 'application/json', ...(token ? {Authorization: `Bearer ${token}`} : {})},
  body: JSON.stringify(body || {}),
}).then(async res => ({status: res.status, body: await res.json()}));

before(async () => {
  // Isolated throwaway mongod; never point these tests at a real database.
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('identity_test'));
  await User.createCollection();
  await User.create([
    {firebaseUid: 'A', email: 'a@example.test', displayName: 'Aman', setupComplete: false},
    {firebaseUid: 'B', email: 'b@example.test', displayName: 'Sandeep', username: 'singhsandeep178',
      mobile: '+919256537003', mobileNormalized: '9256537003', occupation: 'Shop', setupComplete: true},
    {firebaseUid: 'C', email: 'c@example.test', displayName: 'Sandeep Two', username: 'sandeep2', setupComplete: true},
  ]);
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/auth', require('../routes/auth'));
  app.use('/users', require('../routes/users'));
  server = await new Promise(resolve => {const s = app.listen(0, '127.0.0.1', () => resolve(s));});
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) server.close();
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

test('complete-setup without a token is refused', async () => {
  const res = await call('/auth/complete-setup', {body: {firebaseUid: 'A', username: 'aman1', password: 'x123456'}});
  assert.equal(res.status, 401);
  assert.equal((await User.findOne({firebaseUid: 'A'}).lean()).setupComplete, false);
});

test('complete-setup cannot set up another account', async () => {
  const res = await call('/auth/complete-setup', {token: 'C', body: {firebaseUid: 'A', username: 'hijack', password: 'x123456'}});
  assert.equal(res.status, 403);
  assert.equal((await User.findOne({firebaseUid: 'A'}).lean()).username, undefined);
});

test('complete-setup works for the caller, as the apps send it (token + own uid in body)', async () => {
  const res = await call('/auth/complete-setup', {token: 'A', body: {firebaseUid: 'A', username: 'aman1', password: 'x123456'}});
  assert.equal(res.status, 200);
  const user = await User.findOne({firebaseUid: 'A'}).lean();
  assert.equal(user.username, 'aman1');
  assert.equal(user.setupComplete, true);
});

test('search: partial text finds nobody (no browsing)', async () => {
  for (const query of ['sandeep', 'singh', '9256', 'Sandeep', 'example.test']) {
    const res = await call('/users/search', {token: 'A', body: {query}});
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.users, [], query);
  }
});

test('search: full username (with or without @, any case) finds one person without email or phone', async () => {
  for (const query of ['singhsandeep178', '@SinghSandeep178']) {
    const res = await call('/users/search', {token: 'A', body: {query}});
    assert.equal(res.body.users.length, 1, query);
    const [user] = res.body.users;
    assert.equal(user.username, 'singhsandeep178');
    assert.equal(user.occupation, 'Shop');
    assert.equal('email' in user, false);
    assert.equal('mobile' in user, false);
  }
});

test('search: full email (any case) finds the person but does not return the email', async () => {
  const res = await call('/users/search', {token: 'A', body: {query: 'B@Example.test'}});
  assert.equal(res.body.users.length, 1);
  assert.equal(res.body.users[0].username, 'singhsandeep178');
  assert.equal('email' in res.body.users[0], false);
});

test('search: regex characters are plain text and own account is not returned', async () => {
  for (const query of ['.*', '^s', 'a@example.test|b@example.test', '(']) {
    const res = await call('/users/search', {token: 'A', body: {query}});
    assert.equal(res.status, 200, query);
    assert.deepEqual(res.body.users, [], query);
  }
  const self = await call('/users/search', {token: 'B', body: {query: 'singhsandeep178'}});
  assert.deepEqual(self.body.users, []);
});
