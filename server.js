'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createApp } = require('./src/app');
const { ensureAdminFromEnv } = require('./src/accounts');
const { cleanUsername } = require('./src/helpers');

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(dataDir, { recursive: true });

/** Read a secret from the environment, or generate one once and keep it in the data folder. */
function secret(envName, file, generate) {
  if (process.env[envName]) return { value: process.env[envName], generated: false };
  const p = path.join(dataDir, file);
  if (fs.existsSync(p)) return { value: fs.readFileSync(p, 'utf8').trim(), generated: true };
  const value = generate();
  fs.writeFileSync(p, value, { mode: 0o600 });
  return { value, generated: true };
}

const sessionSecret = secret('SESSION_SECRET', '.session-secret', () => crypto.randomBytes(32).toString('hex'));

const { app, db, accounts } = createApp({
  dataDir,
  sessionSecret: sessionSecret.value,
  secureCookies: process.env.SECURE_COOKIES === 'true',
  liveReload: process.env.LIVE_RELOAD === '1',
});
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

const adminNote = ensureAdminFromEnv(accounts, process.env, cleanUsername);
if (adminNote) console.log(adminNote);

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Little Moments is running at http://localhost:${port}`);
  console.log(`Data folder: ${dataDir}`);
  console.log(`Staff sign-in: http://localhost:${port}/studio/login (photographers), http://localhost:${port}/admin/login (superadmin)`);
  if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND disabled = 0").get()) {
    console.log('No superadmin account yet. Create one with:  npm run create-admin -- --email you@example.com');
  }
});
