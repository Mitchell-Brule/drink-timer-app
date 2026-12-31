# Drink Timer

Accounts, a night planned back from bedtime, water reminders and phone push notifications.

    npm install
    npm start      # http://localhost:8140
    npm test

Needs Node 24+.

## Hosting
Needs an always-on Node server (reminders are sent by a timer in the server) with HTTPS and a disk that survives restarts.

- `DATA_DIR`: folder on the persistent disk (database and push keys)
- `VAPID_SUBJECT`: `mailto:` address or the site URL
- `TRUST_PROXY=1`: only behind a host's proxy, so sign-in rate limits use the visitor's address

## Not done
- Email verification and self-serve password reset (need an email service). Meanwhile the owner can run `node scripts/reset-password.js their@email.com` on the server.
- Terms page. `public/privacy.html` says what is stored; have it checked before a wide public launch.
- Tested on a real phone
- One server only (SQLite)

## Planner rules (`plan.js`)
Estimated BAC never planned above 0.08; at most 7 drinks (male) or 5 (female) a night; last drink at least 90 min before bed. Tolerance moves the target by up to 15% and never lifts the cap.

## Cloudflare (free)
`npx wrangler deploy` publishes `worker.js` (Durable Object storage, reminders from alarms). `server.js` is for running locally.
