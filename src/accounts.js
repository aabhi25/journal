'use strict';

const bcrypt = require('bcryptjs');

const HOME = { parent: '/home', photographer: '/studio', admin: '/admin' };
const LOGIN = { parent: '/login', photographer: '/studio/login', admin: '/admin/login' };

function makeAccounts(db) {
  const byEmail = db.prepare('SELECT * FROM users WHERE email = ?');
  const byPhone = db.prepare('SELECT * FROM users WHERE phone = ?');
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');
  const insert = db.prepare(`
    INSERT INTO users (name, email, phone, password_hash, role, studio_name, must_change_password, created_by)
    VALUES (@name, @email, @phone, @password_hash, @role, @studio_name, @must_change_password, @created_by)`);
  const claim = db.prepare(`UPDATE photos SET parent_id = @id, assigned_to = @canonical
                            WHERE parent_id IS NULL AND assigned_to IN (@email, @phone)`);
  const updatePassword = db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?');

  const hash = (password) => bcrypt.hashSync(password, 11);

  return {
    /** { email } or { phone } (from parseIdentifier) -> user row or undefined. */
    find(ident) {
      if (!ident) return undefined;
      return ident.email ? byEmail.get(ident.email) : byPhone.get(ident.phone);
    },

    get(id) { return byId.get(id); },

    /** The identifier photos are filed under for this parent: mobile if they have one, else e-mail. */
    canonical(user) { return user.phone || user.email; },

    /** Check a password; disabled accounts and other roles never match. */
    verify(ident, password, role) {
      const user = this.find(ident);
      const ok = user && user.role === role && !user.disabled
        && bcrypt.compareSync(String(password || ''), user.password_hash);
      return ok ? user : null;
    },

    /**
     * Create an account. For parents, photos already delivered to their e-mail
     * or mobile number are moved into their library. Returns { id, claimed }.
     */
    create({ name, email = null, phone = null, password, role, studioName = null, mustChange = false, createdBy = null }) {
      return db.transaction(() => {
        const id = Number(insert.run({
          name,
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
    conflict({ email, phone }) {
      if (email && byEmail.get(email)) return 'An account with that e-mail already exists.';
      if (phone && byPhone.get(phone)) return 'An account with that mobile number already exists.';
      return null;
    },
  };
}

module.exports = { makeAccounts, HOME, LOGIN };
