'use strict';

const bcrypt = require('bcryptjs');

const HOME = { parent: '/home', photographer: '/studio', admin: '/admin' };
// Everyone signs in on the same page; each account then lands on its own home.
const LOGIN = { parent: '/login', photographer: '/login', admin: '/login' };

function makeAccounts(db) {
  const byEmail = db.prepare('SELECT * FROM users WHERE email = ?');
  const byPhone = db.prepare('SELECT * FROM users WHERE phone = ?');
  const byUsername = db.prepare('SELECT * FROM users WHERE username = ?');
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');
  const insert = db.prepare(`
    INSERT INTO users (name, username, email, phone, password_hash, role, studio_name, must_change_password, created_by)
    VALUES (@name, @username, @email, @phone, @password_hash, @role, @studio_name, @must_change_password, @created_by)`);
  const claim = db.prepare(`UPDATE photos SET parent_id = @id, assigned_to = @canonical
                            WHERE parent_id IS NULL AND assigned_to IN (@email, @phone)`);
  const updatePassword = db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?');

  const hash = (password) => bcrypt.hashSync(password, 11);

  return {
    /** { email }, { phone } or { username } (from parseIdentifier) -> user row or undefined. */
    find(ident) {
      if (!ident) return undefined;
      if (ident.email) return byEmail.get(ident.email);
      if (ident.username) return byUsername.get(ident.username);
      return ident.phone ? byPhone.get(ident.phone) : undefined;
    },

    get(id) { return byId.get(id); },

    /** The identifier photos are filed under for this parent: mobile if they have one, else e-mail. */
    canonical(user) { return user.phone || user.email; },

    /** Check a password; disabled accounts and other roles never match. */
    verify(ident, password, role) {
      const user = this.find(ident);
      const ok = user && (!role || user.role === role) && !user.disabled
        && bcrypt.compareSync(String(password || ''), user.password_hash);
      return ok ? user : null;
    },

    /**
     * Create an account. For parents, photos already delivered to their e-mail
     * or mobile number are moved into their library. Returns { id, claimed }.
     */
    create({ name, username = null, email = null, phone = null, password, role, studioName = null, mustChange = false, createdBy = null }) {
      return db.transaction(() => {
        const id = Number(insert.run({
          name,
          username,
          email,
          phone,
          password_hash: hash(password),
          role,
          studio_name: studioName,
          must_change_password: mustChange ? 1 : 0,
          created_by: createdBy,
        }).lastInsertRowid);
        const claimed = role === 'parent'
          ? claim.run({ id, canonical: phone || email, email, phone }).changes
          : 0;
        return { id, claimed };
      })();
    },

    setPassword(id, password, mustChange = false) {
      updatePassword.run(hash(password), mustChange ? 1 : 0, id);
    },

    /** Human-readable reason an e-mail/phone can't be used for a new account, or null. */
    conflict({ email, phone, username }) {
      if (username && byUsername.get(username)) return 'That username is already taken.';
      if (email && byEmail.get(email)) return 'An account with that e-mail already exists.';
      if (phone && byPhone.get(phone)) return 'An account with that mobile number already exists.';
      return null;
    },
  };
}

/**
 * For hosted setups: create the superadmin from ADMIN_USERNAME / ADMIN_PASSWORD
 * if that account doesn't exist yet. An existing account is left alone, so a
 * password changed later in the app is never overwritten. Returns a message
 * to log, or null when there is nothing to do.
 */
function ensureAdminFromEnv(accounts, env, cleanUsername) {
  const raw = env.ADMIN_USERNAME;
  const password = env.ADMIN_PASSWORD;
  if (!raw || !password) return null;
  const username = cleanUsername(raw);
  if (!username) return `ADMIN_USERNAME "${raw}" isn't a valid username (3–32 letters, digits, dots, dashes or underscores).`;
  const existing = accounts.find({ username });
  if (existing) {
    return existing.role === 'admin' ? null : `ADMIN_USERNAME "${username}" already belongs to a ${existing.role} account; no superadmin was created.`;
  }
  if (password.length < 8) return 'ADMIN_PASSWORD needs at least 8 characters; no superadmin was created.';
  accounts.create({ name: 'Administrator', username, password, role: 'admin' });
  return `Created superadmin "${username}" from ADMIN_USERNAME. Sign in at /login.`;
}

module.exports = { makeAccounts, ensureAdminFromEnv, HOME, LOGIN };
