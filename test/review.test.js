'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-review-'));
const webpush = require('web-push');
const { server, tick, db } = require('../server');

const H = 3600000;
let base;
async function call(method, url, body, cookie) {
  const res = await fetch(base + '/api/' + url, {
    method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json(), cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}
const signup = async email => (await call('POST', 'signup', { email, password: 'password-1234', adult: true })).cookie;
const sub = name => ({ endpoint: `https://fcm.googleapis.com/${name}`, keys: { p256dh: 'a', auth: 'b' } });
const profile = () => ({ weight: 170, age: 24, sex: 'male', tolerance: 5, target: 5, setting: 'friends',
  start: Date.now() - 60000, bed: Date.now() + 6 * H });
const row = email => db.prepare('SELECT * FROM users WHERE email=?').get(email);
const age = email => { // make one water break due now
  const night = JSON.parse(row(email).night);
  night.plan.water.unshift(Date.now() - 1000);
  db.prepare('UPDATE users SET night=? WHERE email=?').run(JSON.stringify(night), email);
};

test.before(async () => { await new Promise(r => server.listen(0, r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

test('a drink logged while reminders are being sent is not wiped out', async t => {
  const a = await signup('a@test.dev'), b = await signup('b@test.dev');
  for (const [c, name] of [[a, 'a'], [b, 'b']]) {
    await call('POST', 'plan', profile(), c);
    await call('POST', 'subscribe', sub(name), c);
  }
  age('a@test.dev'); age('b@test.dev');
  const before = JSON.parse(row('b@test.dev').night).had.length;
  let logged = false;
  t.mock.method(webpush, 'sendNotification', async () => {
    if (logged) return;
    logged = true; // the first push is slow; meanwhile the second person taps "I had one"
    assert.equal((await call('POST', 'drink', {}, b)).status, 200);
  });
  await tick();
  assert.equal(JSON.parse(row('b@test.dev').night).had.length, before + 1);
});

test('a second plan with the same start time does not erase the recorded night', async () => {
  const c = await signup('c@test.dev');
  const start = Date.now() - 9 * H;
  const old = { profile: { ...profile(), start, bed: start + 8 * H }, had: [start, start + H], planned: 2,
    plan: { drinks: [], water: [] } };
  db.prepare('UPDATE users SET night=? WHERE email=?').run(JSON.stringify(old), 'c@test.dev');
  assert.equal((await call('POST', 'plan', { ...profile(), start }, c)).status, 200); // old drinks have worn off: they go to past nights
  const night = JSON.parse(row('c@test.dev').night);
  night.profile.bed = Date.now() - 13 * H; night.had = [start + 7 * H]; night.plan = { drinks: [], water: [] };
  db.prepare('UPDATE users SET night=? WHERE email=?').run(JSON.stringify(night), 'c@test.dev');
  await tick();
  const past = (await call('GET', 'history', null, c)).json.nights;
  assert.equal(past.reduce((n, p) => n + p.had, 0), 3, JSON.stringify(past));
});

test('changing the password stops reminders to other devices', async () => {
  const d = await signup('d@test.dev');
  await call('POST', 'subscribe', sub('old-phone'), d);
  assert.equal((await call('POST', 'password', { password: 'password-1234', next: 'password-5678' }, d)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subs WHERE user=?').get(row('d@test.dev').id).n, 0);
});
