'use strict';

/**
 * Create a superadmin account, or reset an existing superadmin's password.
 *
 *   npm run create-admin -- --username superadmin --set-password
 *       asks for the password (typed twice, not shown on screen)
 *
 *   npm run create-admin -- --email you@example.com [--phone 9876543210] [--name "Your Name"]
 *       prints a temporary password; you choose your own at first sign-in
 *
 * Sign in at /admin/login. For scripted setups, ADMIN_PASSWORD can supply the
 * password instead of the prompt. Passwords are never stored in files or code,
 * only as a bcrypt hash in the database.
 */
const path = require('path');
const { openDb } = require('../src/db');
const { makeAccounts } = require('../src/accounts');
const { cleanEmail, cleanPhone, cleanUsername, tempPassword } = require('../src/helpers');

const USAGE = `Usage:
  npm run create-admin -- --username superadmin --set-password
  npm run create-admin -- --email you@example.com [--phone 9876543210] [--name "Your Name"]`;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const flag = (name) => process.argv.includes(`--${name}`);

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * Read lines from the terminal without echoing them. Handles typed and pasted
 * input (a paste arrives as one chunk, possibly with several lines).
 */
const hidden = { buffer: '', waiting: null, started: false };

function startHiddenInput() {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) fail('No terminal to type a password in. Set ADMIN_PASSWORD instead.');
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk) => {
    for (const ch of chunk) {
      if (ch === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); } // Ctrl+C
      if (ch === '\r' || ch === '\n') {
        if (hidden.waiting) {
          const resolve = hidden.waiting;
          const line = hidden.buffer;
          hidden.waiting = null;
          hidden.buffer = '';
          stdout.write('\n');
          resolve(line);
        }
      } else if (ch === '\u007f' || ch === '\b') {
        hidden.buffer = hidden.buffer.slice(0, -1);
      } else if (ch >= ' ') {
        hidden.buffer += ch;
      }
    }
  });
  hidden.started = true;
}

function askHidden(question) {
  if (!hidden.started) startHiddenInput();
  process.stdout.write(question);
  process.stdin.resume();
  return new Promise((resolve) => { hidden.waiting = resolve; });
}

function stopHiddenInput() {
  if (!hidden.started) return;
  process.stdin.setRawMode(false);
  process.stdin.pause();
}

async function choosePassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  const first = await askHidden('New password: ');
  if (first.length < 8) { stopHiddenInput(); fail('The password needs at least 8 characters.'); }
  const second = await askHidden('Type it again: ');
  stopHiddenInput();
  if (first !== second) fail('The two passwords do not match.');
  return first;
}

async function main() {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const db = openDb(path.join(dataDir, 'app.db'));
  const accounts = makeAccounts(db);
  const countryCode = (db.prepare("SELECT value FROM settings WHERE key = 'country_code'").get() || { value: '91' }).value;

  const username = arg('username') ? cleanUsername(arg('username')) : null;
  const email = arg('email') ? cleanEmail(arg('email')) : null;
  const phone = arg('phone') ? cleanPhone(arg('phone'), countryCode) : null;
  if (arg('username') && !username) fail('A username needs 3–32 letters, digits, dots, dashes or underscores, including at least one letter.');
  if ((arg('email') && !email) || (arg('phone') && !phone) || (!username && !email && !phone)) fail(USAGE);

  const ownPassword = flag('set-password') || Boolean(process.env.ADMIN_PASSWORD);
  const password = ownPassword ? await choosePassword() : tempPassword();
  if (password.length < 8) fail('The password needs at least 8 characters.');

  const existing = (username && accounts.find({ username })) || (email && accounts.find({ email })) || (phone && accounts.find({ phone }));
  if (existing && existing.role !== 'admin') fail(`That ${username ? 'username' : email ? 'e-mail' : 'mobile number'} already belongs to a ${existing.role} account.`);

  if (existing) {
    accounts.setPassword(existing.id, password, !ownPassword);
    db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(existing.id);
    console.log(`Updated the password for superadmin ${existing.username || existing.email || existing.phone}.`);
  } else {
    const conflict = accounts.conflict({ username, email, phone });
    if (conflict) fail(conflict);
    accounts.create({
      name: arg('name') || 'Administrator', username, email, phone, password, role: 'admin', mustChange: !ownPassword,
    });
    console.log(`Created superadmin ${username || email || phone}.`);
  }
  console.log('  Sign in at:  /admin/login');
  console.log(`  With:        ${username || email || phone}`);
  if (!ownPassword) console.log(`  Temporary password:  ${password}   (you'll choose your own after signing in)`);
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
