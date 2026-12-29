'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-'));
const { makePlan, bacAt, SETTINGS, BAC_CAP, MAX_DRINKS } = require('../plan');
const { server, tick, db } = require('../server');

const H = 3600000;
const base = { weight: 170, age: 24, sex: 'male', tolerance: 5, target: 5, setting: 'friends', start: 100 * H, bed: 106 * H };

test('no input can plan past the cap, the drink limit, last call or the minimum gap', () => {
  let checked = 0;
  for (const setting of Object.keys(SETTINGS)) for (const sex of ['male', 'female'])
  for (const weight of [90, 110, 170, 260, 500]) for (const target of [1, 5, 10])
  for (const tolerance of [0, 10]) for (const hours of [1, 4, 9, 16]) {
    const input = { ...base, setting, sex, weight, target, tolerance, bed: base.start + hours * H };
    const plan = makePlan(input);
    const times = plan.drinks.map(d => d.at);
    assert.ok(times.length <= MAX_DRINKS[sex]);
    times.forEach((t, i) => {
      assert.ok(bacAt(input, times, t) <= BAC_CAP + 1e-9);
      assert.ok(t <= plan.lastCall && t >= input.start);
      if (i) assert.ok(t - times[i - 1] >= 30 * 60000);
    });
    checked++;
  }
  assert.equal(checked, 1920);
});

test('higher target means at least as many drinks', () => {
  const n = target => makePlan({ ...base, target }).drinks.length;
  assert.ok(n(1) >= 1);
  assert.ok(n(10) > n(1));
});

test('drinks already had are counted', () => {
  const had = Array(MAX_DRINKS.male).fill(base.start);
  assert.equal(makePlan(base, had, base.start).drinks.length, 0);
});

test('rejects under 19 and bad numbers', () => {
  assert.throws(() => makePlan({ ...base, age: 18 }), /19/);
  assert.throws(() => makePlan({ ...base, weight: '' }), /Weight/);
  assert.throws(() => makePlan({ ...base, bed: base.start }), /Bedtime/);
});

test('accounts and plans over HTTP', async t => {
  await new Promise(r => server.listen(0, r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, route, body) => {
    const res = await fetch(url + route, { method, body: body && JSON.stringify(body),
      headers: { cookie, ...(body && { 'content-type': 'application/json' }) } });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const account = { email: 'Test@Example.com', password: 'test-password-1', adult: true };
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('POST', '/api/signup', { ...account, adult: false })).status, 400);
  assert.equal((await call('POST', '/api/signup', account)).status, 200);
  assert.equal((await call('POST', '/api/signup', account)).status, 409);
  assert.equal((await call('POST', '/api/drink', {})).status, 409);

  const now = Date.now();
  const plan = await call('POST', '/api/plan', { ...base, start: now - 1000, bed: now + 6 * H });
  assert.equal(plan.status, 200);
  assert.equal(plan.data.night.had.length, 1, 'a drink due now is counted');
  assert.equal((await call('POST', '/api/drink', {})).data.night.had.length, 2);
  assert.equal((await call('POST', '/api/undo', {})).data.night.had.length, 1);
  assert.equal((await call('POST', '/api/stop', {})).data.night.drinks.length, 0);
  let over;
  for (let i = 0; i < 6; i++) over = (await call('POST', '/api/drink', {})).data.night;
  assert.equal(over.drinks.length, 0, 'stays stopped');
  assert.ok(over.warning, 'warns once far past the plan');
  assert.ok(over.water.length, 'still reminds about water after stopping');
  assert.equal((await call('POST', '/api/subscribe', { endpoint: 'https://127.0.0.1/x', keys: { p256dh: 'a', auth: 'b' } })).status, 400);
  await tick();
  assert.equal((await call('GET', '/server.js')).status, 404);
  assert.equal((await call('GET', '/..%2fserver.js')).status, 404);

  const saved = cookie;
  assert.equal((await call('POST', '/api/logout', {})).status, 200);
  cookie = saved;
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('POST', '/api/login', { ...account, password: 'wrong-password' })).status, 401);
  assert.equal((await call('POST', '/api/login', account)).status, 200);
  assert.equal((await call('DELETE', '/api/account', {})).status, 200);
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
});

test('past the limit: the screen is told, and water reminders keep coming', () => {
  const { warningFor, waterUntilBed } = require('../plan');
  const at = base.start;
  const none = makePlan(base, Array(MAX_DRINKS.male).fill(at), at);
  assert.equal(none.drinks.length, 0);
  assert.ok(none.water.length >= 4, 'water reminders even with no drinks left');
  none.water.forEach((t, i) => assert.ok(t > at && t < base.bed && (!i || t > none.water[i - 1])));
  assert.equal(makePlan(base, [], base.bed).water.length, 0, 'nobody who had nothing gets reminders');
  assert.equal(warningFor(base, [], at), null);
  assert.equal(warningFor(base, Array(5).fill(at), at), 'over');
  assert.equal(warningFor(base, Array(9).fill(at), at), 'danger');
  assert.equal(warningFor(base, Array(8).fill(at - 12 * H), at), 'over', 'over the drink count after it wore off');
  assert.deepEqual(waterUntilBed(base.bed, base.bed), []);
});

test('start times after midnight typed in the evening mean later tonight', () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const code = /function nightTimes[\s\S]*?\r?\n}/.exec(src)[0];
  const nightAt = (nowArgs, start, bed) => {
    const now = new Date(...nowArgs).getTime();
    class FakeDate extends Date {
      constructor(...a) { super(...(a.length ? a : [now])); }
      static now() { return now; }
    }
    const out = new Function('Date', code + '; return nightTimes;')(FakeDate)(start, bed);
    return [new Date(out.start), new Date(out.bed)].map(d => `${d.getDate()} ${d.getHours()}:${d.getMinutes()}`);
  };
  assert.deepEqual(nightAt([2027, 1, 10, 23, 0], '00:30', '03:00'), ['11 0:30', '11 3:0']);
  assert.deepEqual(nightAt([2027, 1, 10, 19, 0], '20:00', '01:00'), ['10 20:0', '11 1:0']);
  assert.deepEqual(nightAt([2027, 1, 11, 0, 30], '20:00', '01:00'), ['10 20:0', '11 1:0']);
});

test('skipping, past nights, password change and reset', async t => {
  const { execFileSync } = require('node:child_process');
  await new Promise(r => server.listen(0, r));
  // its own address, so the sign-in limit used up by the tests above does not apply
  process.env.TRUST_PROXY = '1';
  t.after(() => { server.close(); delete process.env.TRUST_PROXY; });
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    return async (method, route, body) => {
      const res = await fetch(url + route, { method, body: body && JSON.stringify(body),
        headers: { cookie, 'x-forwarded-for': '10.0.0.9', ...(body && { 'content-type': 'application/json' }) } });
      if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
  };
  const call = client(), other = client();
  const account = { email: 'night@example.com', password: 'test-password-1', adult: true };
  assert.equal((await call('POST', '/api/signup', account)).status, 200);

  const now = Date.now();
  const input = { ...base, target: 8, start: now + 60000, bed: now + 7 * H };
  let night = (await call('POST', '/api/plan', input)).data.night;
  const before = night.drinks;
  assert.ok(before.length >= 3);
  night = (await call('POST', '/api/skip', {})).data.night;
  assert.equal(night.drinks.length, before.length - 1, 'one fewer for the night');
  assert.ok(night.drinks[0].at >= before[0].at + 45 * 60000, 'a full gap before the next');
  assert.equal(night.had.length, 0);
  night = (await call('POST', '/api/drink', {})).data.night;
  assert.ok(night.drinks.length <= before.length - 2, 'the skip still holds after a replan');

  // the night ends: tick() files it away
  const row = db.prepare('SELECT id, night FROM users WHERE email=?').get(account.email);
  const stored = JSON.parse(row.night);
  const back = 30 * H;
  stored.profile.start -= back; stored.profile.bed -= back;
  stored.had = stored.had.map(x => x - back);
  stored.plan.drinks = []; stored.plan.water = [];
  db.prepare('UPDATE users SET night=? WHERE id=?').run(JSON.stringify(stored), row.id);
  await tick();
  const past = (await call('GET', '/api/history')).data.nights;
  assert.equal(past.length, 1);
  assert.equal(past[0].had, 1);
  assert.equal(past[0].planned, before.length);
  assert.ok(past[0].peak > 0);
  const dump = (await call('GET', '/api/export')).data;
  assert.equal(dump.email, account.email);
  assert.ok(!JSON.stringify(dump).includes('hash'));
  assert.equal((await call('DELETE', '/api/history', {})).data.nights.length, 0);

  assert.equal((await other('POST', '/api/login', account)).status, 200);
  assert.equal((await call('POST', '/api/password', { password: 'nope-nope', next: 'another-password' })).status, 403);
  assert.equal((await call('POST', '/api/password', { password: account.password, next: 'short' })).status, 400);
  assert.equal((await call('POST', '/api/password', { password: account.password, next: 'another-password' })).status, 200);
  assert.equal((await call('GET', '/api/me')).status, 200, 'this device stays signed in');
  assert.equal((await other('GET', '/api/me')).status, 401, 'others are signed out');

  const out = execFileSync(process.execPath, [path.join(__dirname, '../scripts/reset-password.js'), account.email],
    { env: process.env }).toString();
  const password = /: (\S+)/.exec(out)[1];
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('POST', '/api/login', { ...account, password })).status, 200);
});

