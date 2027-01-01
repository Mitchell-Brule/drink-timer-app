/* Drink Timer: accounts, plans and push reminders. Node 24+. */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const webpush = require('web-push');
const { createApp, SCHEMA } = require('./core');

const PORT = Number(process.env.PORT || 8140);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'drinktimer.db'));
db.exec('PRAGMA foreign_keys = ON;\n' + SCHEMA);

/* VAPID keys: from the environment, else made once and kept with the data. */
const keyFile = path.join(DATA, 'vapid.json');
let vapid = { publicKey: process.env.VAPID_PUBLIC, privateKey: process.env.VAPID_PRIVATE };
if (!vapid.publicKey) {
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify(webpush.generateVAPIDKeys()));
  vapid = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://example.com', vapid.publicKey, vapid.privateKey);

const { routes, tick, Oops, hashPassword } = createApp({ db, publicKey: vapid.publicKey,
  trustProxy: () => process.env.TRUST_PROXY, send: (...args) => webpush.sendNotification(...args) });

async function readBody(req) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new Oops('Send JSON.', 415);
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 10000) throw new Oops('Too big.', 413);
  }
  try { return JSON.parse(text || '{}') || {}; } catch { throw new Oops('Bad JSON.'); }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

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
    if (!/^[\w-]+\.(html|js|css|json|png|svg)$/.test(name)) throw new Oops('Not found.', 404);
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
