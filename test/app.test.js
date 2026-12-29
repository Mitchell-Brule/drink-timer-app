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
  assert.equal((await call('POST', '/api/drink', {})).data.night.drinks.length, 0, 'stays stopped');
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
