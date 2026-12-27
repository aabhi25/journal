'use strict';

/**
 * Create a superadmin account (or reset an existing superadmin's password).
 *
 *   npm run create-admin -- --email you@example.com [--phone 9876543210] [--name "Your Name"]
 *
 * Prints a temporary password; you choose your own at first sign-in (/admin/login).
 */
const path = require('path');
const { openDb } = require('../src/db');
const { makeAccounts } = require('../src/accounts');
const { cleanEmail, cleanPhone, tempPassword } = require('../src/helpers');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const db = openDb(path.join(dataDir, 'app.db'));
const accounts = makeAccounts(db);
const countryCode = (db.prepare("SELECT value FROM settings WHERE key = 'country_code'").get() || { value: '91' }).value;

const email = arg('email') ? cleanEmail(arg('email')) : null;
const phone = arg('phone') ? cleanPhone(arg('phone'), countryCode) : null;
const name = arg('name') || 'Administrator';

if ((arg('email') && !email) || (arg('phone') && !phone) || (!email && !phone)) {
  console.error('Usage: npm run create-admin -- --email you@example.com [--phone 9876543210] [--name "Your Name"]');
  process.exit(1);
}

const password = tempPassword();
const existing = (email && accounts.find({ email })) || (phone && accounts.find({ phone }));
if (existing && existing.role !== 'admin') {
  console.error(`That ${email ? 'e-mail' : 'mobile number'} already belongs to a ${existing.role} account.`);
  process.exit(1);
}
if (existing) {
  accounts.setPassword(existing.id, password, true);
  db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(existing.id);
  console.log(`Reset the password for superadmin ${existing.name}.`);
} else {
  accounts.create({ name, email, phone, password, role: 'admin', mustChange: true });
  console.log(`Created superadmin ${name}.`);
}
console.log(`  Sign in at:          /admin/login`);
console.log(`  With:                ${email || phone}`);
console.log(`  Temporary password:  ${password}   (you'll choose your own after signing in)`);
