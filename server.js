'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createApp } = require('./src/app');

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
const inviteCode = secret('PHOTOGRAPHER_INVITE_CODE', '.photographer-invite-code',
  () => `studio-${crypto.randomBytes(4).toString('hex')}`);

const { app } = createApp({
  dataDir,
  sessionSecret: sessionSecret.value,
  photographerCode: inviteCode.value,
  secureCookies: process.env.SECURE_COOKIES === 'true',
});
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Little Moments is running at http://localhost:${port}`);
  console.log(`Data folder: ${dataDir}`);
  if (inviteCode.generated) console.log(`Photographer invite code: ${inviteCode.value}  (set PHOTOGRAPHER_INVITE_CODE to change it)`);
});
