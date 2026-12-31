'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-'));

test('a guest can plan, then sign up and keep the night', async t => {
  const { server } = require('../server');
  await new Promise(r => server.listen(0, r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, route, body) => {
    const res = await fetch(url + route, { method, body: body && JSON.stringify(body),
      headers: { cookie, ...(body && { 'content-type': 'application/json' }) } });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await call('POST', '/api/guest', {})).status, 400);
  assert.equal((await call('POST', '/api/guest', { adult: true })).status, 200);
  const start = Date.now();
  assert.equal((await call('POST', '/api/plan', { weight: 170, age: 24, sex: 'male', tolerance: 5, target: 5,
    setting: 'friends', start, bed: start + 5 * 3600000 })).status, 200);
  assert.equal((await call('GET', '/api/me')).data.guest, true);
  assert.equal((await call('POST', '/api/signup', { email: 'was-guest@example.com', password: 'test-password-1', adult: true })).status, 200);
  const me = (await call('GET', '/api/me')).data;
  assert.equal(me.guest, false);
  assert.equal(me.email, 'was-guest@example.com');
  assert.ok(me.night);
});
