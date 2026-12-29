/* Drink Timer: accounts, plans and push reminders. Node 24+. */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const webpush = require('web-push');
const { makePlan, validate, bacAt, waterUntilBed, warningFor, SETTINGS } = require('./plan');

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT || 8140);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const SESSION_DAYS = 30;
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'drinktimer.db'));
db.exec(`PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, hash TEXT NOT NULL,
  profile TEXT, night TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER REFERENCES users ON DELETE CASCADE, expires INTEGER);
CREATE TABLE IF NOT EXISTS subs(endpoint TEXT PRIMARY KEY, user INTEGER REFERENCES users ON DELETE CASCADE, sub TEXT);
CREATE TABLE IF NOT EXISTS nights(user INTEGER REFERENCES users ON DELETE CASCADE, start INTEGER, setting TEXT,
  planned INTEGER, had INTEGER, peak REAL, PRIMARY KEY(user, start));`);

/* VAPID keys: from the environment, else made once and kept with the data. */
const keyFile = path.join(DATA, 'vapid.json');
let vapid = { publicKey: process.env.VAPID_PUBLIC, privateKey: process.env.VAPID_PRIVATE };
if (!vapid.publicKey) {
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify(webpush.generateVAPIDKeys()));
  vapid = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://example.com', vapid.publicKey, vapid.privateKey);

class Oops extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

async function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + (await scrypt(pw, salt, 32)).toString('hex');
}
async function checkPassword(pw, stored) {
  const fresh = await hashPassword(pw, stored.split(':')[0]);
  return crypto.timingSafeEqual(Buffer.from(fresh), Buffer.from(stored));
}

/* slow down password guessing: 10 tries per address per 15 minutes */
const tries = new Map();
function limit(req) {
  // TRUST_PROXY=1 only behind a host that appends the real address to x-forwarded-for
  const fwd = process.env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : '';
  const ip = fwd || req.socket.remoteAddress;
  const now = Date.now();
  const t = tries.get(ip);
  if (!t || now > t.reset) return tries.set(ip, { n: 1, reset: now + 15 * 60000 });
  if (++t.n > 10) throw new Oops('Too many tries. Wait 15 minutes.', 429);
}

function newSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(token), userId, Date.now() + SESSION_DAYS * 86400000);
  setCookie(req, res, token, SESSION_DAYS * 86400);
}
function setCookie(req, res, value, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `dt=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}
const cookieToken = req => (/(?:^|; )dt=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
function currentUser(req) {
  const token = cookieToken(req);
  const row = token && db.prepare(
    'SELECT users.* FROM sessions JOIN users ON users.id=sessions.user WHERE token=? AND expires>?').get(sha(token), Date.now());
  if (!row) throw new Oops('Please sign in.', 401);
  return row;
}

/* A night = { profile, had:[times], plan, sentDrinks:n, sentWater:n } */
const getNight = user => user.night ? JSON.parse(user.night) : null;
const saveNight = (id, night) => db.prepare('UPDATE users SET night=? WHERE id=?').run(night ? JSON.stringify(night) : null, id);

/* Count planned drinks whose time has come, so the estimate never reads low. */
function settle(night, now = Date.now()) {
  if (!night) return { night, due: [], water: [] };
  const due = night.plan.drinks.filter(d => d.at <= now);
  if (due.length) {
    night.had.push(...due.map(d => d.at));
    night.plan.drinks = night.plan.drinks.filter(d => d.at > now);
  }
  const water = night.plan.water.filter(t => t <= now);
  night.plan.water = night.plan.water.filter(t => t > now);
  return { night, due, water };
}

/* Each skipped drink means one fewer for the rest of the night, and a full gap before the next one. */
function replan(night, now = Date.now()) {
  let fresh = makePlan(night.profile, night.had, now);
  if (night.skips) {
    fresh = makePlan(night.profile, night.had, now,
      { notBefore: night.holdUntil, maxNew: Math.max(0, fresh.drinks.length - night.skips) });
  }
  fresh.water = fresh.water.filter(t => t > now);
  night.plan = fresh;
}

/* Keep a short record of a finished night: what was planned, what was had, and the highest estimate. */
function archive(userId, night) {
  if (!night?.had.length) return;
  const had = [...night.had].sort((a, b) => a - b);
  const peak = Math.max(...had.map(t => bacAt(night.profile, had, t)));
  // Two nights can share a start time (a new plan typed with the same one): add them up, never overwrite.
  db.prepare(`INSERT INTO nights VALUES(?,?,?,?,?,?) ON CONFLICT(user, start) DO UPDATE SET
    had = had + excluded.had, peak = max(peak, excluded.peak), planned = coalesce(planned, excluded.planned)`).run(userId, night.profile.start,
    SETTINGS[night.profile.setting].name, night.planned ?? null, had.length, Number(peak.toFixed(3)));
  db.prepare('DELETE FROM nights WHERE user=? AND start NOT IN (SELECT start FROM nights WHERE user=? ORDER BY start DESC LIMIT 60)')
    .run(userId, userId);
}
const history = userId => db.prepare('SELECT start, setting, planned, had, peak FROM nights WHERE user=? ORDER BY start DESC').all(userId);

function view(night) {
  if (!night) return null;
  const now = Date.now();
  return { ...night.plan, had: night.had, stopped: Boolean(night.stopped),
    warning: warningFor(night.profile, night.had, now),
    bac: Number(bacAt(night.profile, night.had, now).toFixed(3)) };
}

async function push(userId, title, body) {
  for (const row of db.prepare('SELECT * FROM subs WHERE user=?').all(userId)) {
    try {
      await webpush.sendNotification(JSON.parse(row.sub), JSON.stringify({ title, body }), { TTL: 900, timeout: 10000 });
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM subs WHERE endpoint=?').run(row.endpoint);
      else console.warn('push failed:', e.statusCode || e.message);
    }
  }
}

async function tick() {
  for (const { id } of db.prepare('SELECT id FROM users WHERE night IS NOT NULL').all()) {
    // Read each one only now: sending the previous person's reminder can take seconds,
    // and saving an older copy would wipe a drink or Stop tapped in the meantime.
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    const night = user && getNight(user);
    if (!night) continue;
    if (Date.now() > night.profile.bed + 12 * 3600000) {
      archive(user.id, settle(night, night.profile.bed).night);
      saveNight(user.id, null);
      continue;
    }
    const { due, water } = settle(night);
    if (!due.length && !water.length) continue;
    saveNight(user.id, night);
    const next = night.plan.drinks[0];
    if (due.length) {
      await push(user.id, `Planned time for drink ${night.had.length}`,
        next ? 'Skipping it is fine. Tap Undo if you do. Water comes next.' : 'That is the last one in the plan. Water from here.');
    } else {
      await push(user.id, 'Water break', 'Have a full glass of water.');
    }
  }
}

async function readBody(req) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new Oops('Send JSON.', 415);
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 10000) throw new Oops('Too big.', 413);
  }
  try { return JSON.parse(text || '{}') || {}; } catch { throw new Oops('Bad JSON.'); }
}

const credentials = b => {
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new Oops('Enter a real email address.');
  if (password.length < 8 || password.length > 200) throw new Oops('Password needs at least 8 characters.');
  return { email, password };
};

const routes = {
  'GET /api/config': () => ({ pushKey: vapid.publicKey,
    settings: Object.entries(SETTINGS).map(([id, s]) => ({ id, name: s.name })) }),

  'POST /api/signup': async (req, res, body) => {
    limit(req);
    const { email, password } = credentials(body);
    if (body.adult !== true) throw new Oops('Confirm you are 19 or older.');
    const hash = await hashPassword(password);
    let id;
    try { id = db.prepare('INSERT INTO users(email,hash) VALUES(?,?)').run(email, hash).lastInsertRowid; }
    catch { throw new Oops('That email already has an account. Sign in instead.', 409); }
    newSession(req, res, id);
    return { email };
  },

  'POST /api/login': async (req, res, body) => {
    limit(req);
    const { email, password } = credentials(body);
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user || !(await checkPassword(password, user.hash))) throw new Oops('Wrong email or password.', 401);
    newSession(req, res, user.id);
    return { email };
  },

  'POST /api/logout': (req, res) => {
    const user = currentUser(req);
    db.prepare('DELETE FROM sessions WHERE token=?').run(sha(cookieToken(req)));
    db.prepare('DELETE FROM subs WHERE user=?').run(user.id);
    setCookie(req, res, '', 0);
    return {};
  },

  'DELETE /api/account': (req, res) => {
    db.prepare('DELETE FROM users WHERE id=?').run(currentUser(req).id);
    setCookie(req, res, '', 0);
    return {};
  },

  'GET /api/history': req => ({ nights: history(currentUser(req).id) }),

  'DELETE /api/history': req => {
    db.prepare('DELETE FROM nights WHERE user=?').run(currentUser(req).id);
    return { nights: [] };
  },

  'GET /api/export': req => {
    const user = currentUser(req);
    return { email: user.email, exported: new Date().toISOString(), profile: user.profile && JSON.parse(user.profile),
      tonight: getNight(user), pastNights: history(user.id) };
  },

  'POST /api/password': async (req, res, body) => {
    limit(req);
    const user = currentUser(req);
    if (!(await checkPassword(String(body.password || '').slice(0, 200), user.hash))) throw new Oops('Current password is wrong.', 403);
    const next = String(body.next || '');
    if (next.length < 8 || next.length > 200) throw new Oops('Password needs at least 8 characters.');
    db.prepare('UPDATE users SET hash=? WHERE id=?').run(await hashPassword(next), user.id);
    // sign out everywhere else, keep this device
    db.prepare('DELETE FROM sessions WHERE user=? AND token<>?').run(user.id, sha(cookieToken(req)));
    db.prepare('DELETE FROM subs WHERE user=?').run(user.id); // this device signs up again right after
    return {};
  },

  'GET /api/me': req => {
    const user = currentUser(req);
    const { night } = settle(getNight(user)); // shown, not saved: tick() saves and notifies
    return { email: user.email, profile: user.profile && JSON.parse(user.profile), night: view(night) };
  },

  'POST /api/plan': (req, res, body) => {
    const user = currentUser(req);
    let profile;
    try { profile = validate(body); } catch (e) { throw new Oops(e.message); }
    const now = Date.now();
    if (profile.bed <= now) throw new Oops('That bedtime has already passed.');
    // drinks already had stay counted until they have worn off
    const old = settle(getNight(user)).night;
    const had = old && bacAt(profile, old.had, now) > 0 ? old.had : [];
    if (old && !had.length) archive(user.id, old);
    const night = { profile, had };
    replan(night, now);
    // still the same night: keep what was first planned
    night.planned = had.length ? old.planned : night.plan.drinks.length;
    // and remember when it began, so it is recorded once
    if (had.length) night.profile = { ...profile, start: Math.min(profile.start, old.profile.start) };
    db.prepare('UPDATE users SET profile=? WHERE id=?').run(JSON.stringify(profile), user.id);
    settle(night, now);
    saveNight(user.id, night);
    return { night: view(night) };
  },

  'POST /api/drink': req => change(req, night => {
    night.had.push(Date.now());
    if (!night.stopped) replan(night);
  }),

  'POST /api/undo': req => change(req, night => {
    night.had.pop();
    if (!night.stopped) {
      replan(night);
      // never hand back a drink straight away after an undo
      night.plan.drinks = night.plan.drinks.filter(d => d.at > Date.now() + 10 * 60000);
    }
  }),

  'POST /api/skip': req => change(req, night => {
    const next = night.plan.drinks[0];
    if (!next) throw new Oops('There is no planned drink to skip.', 409);
    night.skips = (night.skips || 0) + 1;
    night.holdUntil = next.at + SETTINGS[night.profile.setting].gap * 60000;
    replan(night);
  }),

  'POST /api/stop': req => change(req, night => {
    night.stopped = true;
    night.plan.drinks = [];
    night.plan.water = waterUntilBed(Date.now(), night.profile.bed);
  }),

  'POST /api/subscribe': (req, res, body) => {
    const user = currentUser(req);
    let url;
    try { url = new URL(body.endpoint); } catch { throw new Oops('Bad subscription.'); }
    if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || !body.keys?.p256dh || !body.keys?.auth)
      throw new Oops('Bad subscription.');
    db.prepare('INSERT OR REPLACE INTO subs VALUES(?,?,?)').run(body.endpoint, user.id, JSON.stringify(body));
    return {};
  },

  'POST /api/test-push': async req => {
    await push(currentUser(req).id, 'Drink Timer', 'Notifications work.');
    return {};
  },
};

function change(req, fn) {
  const user = currentUser(req);
  const { night } = settle(getNight(user));
  if (!night) throw new Oops('Make a plan first.', 409);
  fn(night);
  saveNight(user.id, night);
  return { night: view(night) };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname.startsWith('/api/')) {
      const handler = routes[`${req.method} ${pathname}`];
      if (!handler) throw new Oops('Not found.', 404);
      const body = req.method === 'GET' ? {} : await readBody(req);
      const out = await handler(req, res, body);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(out));
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w-]+\.(html|js|css|json|png)$/.test(name)) throw new Oops('Not found.', 404);
    const file = await fs.promises.readFile(path.join(PUBLIC, name)).catch(() => { throw new Oops('Not found.', 404); });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)], 'Cache-Control': 'no-cache' });
    res.end(file);
  } catch (e) {
    if (!e.status) console.error(e);
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'Something broke.' }));
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Drink Timer on http://localhost:${PORT}`));
  setInterval(() => tick().catch(e => console.error(e)), 20000);
}
module.exports = { server, tick, db, hashPassword };
