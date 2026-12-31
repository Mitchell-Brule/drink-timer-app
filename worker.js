/* Cloudflare entry: one Durable Object holds the database and sends the reminders from an alarm. */
import { DurableObject } from 'cloudflare:workers';
import webpush from 'web-push';
import core from './core.js';

const EVERY = 20000;

export class DrinkTimer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(core.SCHEMA);
    this.db = { prepare: q => ({
      get: (...a) => sql.exec(q, ...a).toArray()[0],
      all: (...a) => sql.exec(q, ...a).toArray(),
      run: (...a) => { sql.exec(q, ...a).toArray(); },
    }) };
    ctx.blockConcurrencyWhile(async () => {
      let vapid = await ctx.storage.get('vapid');
      if (!vapid) await ctx.storage.put('vapid', vapid = webpush.generateVAPIDKeys());
      const send = async (sub, payload, options) => {
        const r = webpush.generateRequestDetails(sub, payload,
          { ...options, vapidDetails: { subject: env.VAPID_SUBJECT, ...vapid } });
        const { 'Content-Length': _, ...headers } = r.headers;
        const res = await fetch(r.endpoint, { method: r.method, headers, body: r.body, signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw Object.assign(new Error('push failed'), { statusCode: res.status });
      };
      this.app = core.createApp({ db: this.db, publicKey: vapid.publicKey, send, trustProxy: () => false });
    });
  }

  async fetch(request) {
    const { routes, Oops } = this.app;
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });
    try {
      const handler = routes[`${request.method} ${new URL(request.url).pathname}`];
      if (!handler) throw new Oops('Not found.', 404);
      let body = {};
      if (request.method !== 'GET') {
        if (!String(request.headers.get('content-type')).startsWith('application/json')) throw new Oops('Send JSON.', 415);
        const text = await request.text();
        if (text.length > 10000) throw new Oops('Too big.', 413);
        try { body = JSON.parse(text || '{}') || {}; } catch { throw new Oops('Bad JSON.'); }
      }
      const req = { headers: { ...Object.fromEntries(request.headers), 'x-forwarded-proto': 'https' },
        socket: { remoteAddress: request.headers.get('cf-connecting-ip') } };
      const res = { setHeader: (name, value) => { headers[name] = value; } };
      const out = await handler(req, res, body);
      if (this.active() && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + EVERY);
      return reply(200, out);
    } catch (e) {
      if (!e.status) console.error(e);
      return reply(e.status || 500, { error: e.status ? e.message : 'Something broke.' });
    }
  }

  active() { return Boolean(this.db.prepare('SELECT 1 FROM users WHERE night IS NOT NULL LIMIT 1').get()); }

  async alarm() {
    try { await this.app.tick(); }
    finally { if (this.active()) await this.ctx.storage.setAlarm(Date.now() + EVERY); }
  }
}

export default {
  fetch: (request, env) => env.APP.get(env.APP.idFromName('main')).fetch(request),
};
