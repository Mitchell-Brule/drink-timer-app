/* Someone forgot their password. Run on the server:  node scripts/reset-password.js their@email.com
   Prints a new random password once and signs that account out everywhere. Uses DATA_DIR like the server. */
'use strict';
const crypto = require('node:crypto');
const { db, hashPassword } = require('../server');

(async () => {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const user = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (!user) throw new Error(email ? `No account for ${email}.` : 'Give the account email.');
  const password = crypto.randomBytes(9).toString('base64url');
  db.prepare('UPDATE users SET hash=? WHERE id=?').run(await hashPassword(password), user.id);
  db.prepare('DELETE FROM sessions WHERE user=?').run(user.id);
  db.prepare('DELETE FROM subs WHERE user=?').run(user.id);
  console.log(`New password for ${email}: ${password}`);
})().catch(e => { console.error(e.message); process.exitCode = 1; });
