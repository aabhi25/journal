'use strict';

const crypto = require('crypto');

const DEFAULTS = {
  parent_signup: '0',          // parents may create their own accounts (off = invite only, with a waitlist)
  country_code: '91',          // added to 10-digit mobile numbers typed without one
  storage_driver: 'local',     // 'local' or 'r2'
  r2_account_id: '',
  r2_bucket: '',
  r2_access_key_id: '',
  r2_secret_access_key: '',    // stored encrypted
  r2_endpoint: '',             // optional override (EU jurisdiction, testing)
  ai_provider: '',             // '', 'claude' or 'openai': powers AI-written memory books
  ai_claude_key: '',           // stored encrypted
  ai_claude_model: '',
  ai_openai_key: '',           // stored encrypted
  ai_openai_model: '',
};
const SECRET_KEYS = new Set(['r2_secret_access_key', 'ai_claude_key', 'ai_openai_key']);

/**
 * Key/value settings kept in the database. Secret values are encrypted with
 * AES-256-GCM using a key derived from the session secret, so a copy of the
 * database alone does not reveal them.
 */
class Settings {
  constructor(db, sessionSecret) {
    this.db = db;
    this.key = crypto.createHash('sha256').update(`little-moments:settings:${sessionSecret}`).digest();
    this.getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
    this.setStmt = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
                               ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    this.version = 0;
  }

  get(key) {
    const row = this.getStmt.get(key);
    if (!row) return DEFAULTS[key] ?? '';
    return SECRET_KEYS.has(key) ? this.decrypt(row.value) : row.value;
  }

  bool(key) { return this.get(key) === '1'; }

  setMany(values) {
    this.db.transaction(() => {
      for (const [key, raw] of Object.entries(values)) {
        const value = String(raw ?? '');
        this.setStmt.run(key, SECRET_KEYS.has(key) && value ? this.encrypt(value) : value);
      }
    })();
    this.version += 1;
  }

  encrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return `v1:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')}`;
  }

  /** Returns '' when the value can't be decrypted (e.g. SESSION_SECRET changed). */
  decrypt(stored) {
    if (!stored || !stored.startsWith('v1:')) return '';
    try {
      const buf = Buffer.from(stored.slice(3), 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      return '';
    }
  }

  r2Config() {
    return {
      accountId: this.get('r2_account_id'),
      bucket: this.get('r2_bucket'),
      accessKeyId: this.get('r2_access_key_id'),
      secretAccessKey: this.get('r2_secret_access_key'),
      endpoint: this.get('r2_endpoint'),
    };
  }
}

module.exports = { Settings };
