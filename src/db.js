'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL CHECK (role IN ('parent', 'photographer')),
  studio_name   TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS children (
  id              INTEGER PRIMARY KEY,
  parent_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  birthdate       TEXT,
  avatar_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_children_parent ON children(parent_id);

-- A photo is owned by the account that uploaded it (uploaded_by).
-- parent_id is the family library it appears in. Photographers assign by
-- e-mail; if that parent has not signed up yet, parent_id stays NULL and the
-- photo is claimed automatically when an account with assigned_email registers.
-- (Migration 2 renames assigned_email to assigned_to: it holds an e-mail or a mobile number.)
CREATE TABLE IF NOT EXISTS photos (
  id             INTEGER PRIMARY KEY,
  file_key       TEXT    NOT NULL UNIQUE,
  original_ext   TEXT    NOT NULL,
  original_name  TEXT    NOT NULL,
  width          INTEGER,
  height         INTEGER,
  uploaded_by    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source         TEXT    NOT NULL CHECK (source IN ('parent', 'photographer')),
  parent_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  assigned_email TEXT    COLLATE NOCASE,
  child_id       INTEGER REFERENCES children(id) ON DELETE SET NULL,
  caption        TEXT    NOT NULL DEFAULT '',
  taken_on       TEXT,
  seen           INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photos_parent   ON photos(parent_id);
CREATE INDEX IF NOT EXISTS idx_photos_uploader ON photos(uploaded_by);
CREATE INDEX IF NOT EXISTS idx_photos_email    ON photos(assigned_email);
CREATE INDEX IF NOT EXISTS idx_photos_child    ON photos(child_id);

CREATE TABLE IF NOT EXISTS journals (
  id             INTEGER PRIMARY KEY,
  parent_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  child_id       INTEGER REFERENCES children(id) ON DELETE SET NULL,
  title          TEXT    NOT NULL,
  subtitle       TEXT    NOT NULL DEFAULT '',
  theme          TEXT    NOT NULL DEFAULT 'classic',
  cover_photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_journals_parent ON journals(parent_id);

CREATE TABLE IF NOT EXISTS journal_pages (
  id          INTEGER PRIMARY KEY,
  journal_id  INTEGER NOT NULL REFERENCES journals(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  title       TEXT    NOT NULL DEFAULT '',
  memory_date TEXT,
  body        TEXT    NOT NULL DEFAULT '',
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pages_journal ON journal_pages(journal_id, position);

CREATE TABLE IF NOT EXISTS journal_page_photos (
  page_id  INTEGER NOT NULL REFERENCES journal_pages(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (page_id, photo_id)
);
`;

// Each migration runs once, in order; PRAGMA user_version records progress.
const MIGRATIONS = [
  // 1: initial schema (SCHEMA above).
  null,
  // 2: admin role, sign-in by mobile number, temporary passwords, disabled accounts,
  //    settings (storage config), and per-photo storage location.
  (db) => {
    db.exec(`
      CREATE TABLE users_new (
        id                   INTEGER PRIMARY KEY,
        name                 TEXT    NOT NULL,
        email                TEXT    UNIQUE COLLATE NOCASE,
        phone                TEXT    UNIQUE,
        password_hash        TEXT    NOT NULL,
        role                 TEXT    NOT NULL CHECK (role IN ('parent', 'photographer', 'admin')),
        studio_name          TEXT,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        disabled             INTEGER NOT NULL DEFAULT 0,
        created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
        CHECK (email IS NOT NULL OR phone IS NOT NULL)
      );
      INSERT INTO users_new (id, name, email, password_hash, role, studio_name, created_at)
        SELECT id, name, email, password_hash, role, studio_name, created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;

      ALTER TABLE photos RENAME COLUMN assigned_email TO assigned_to;
      ALTER TABLE photos ADD COLUMN storage TEXT NOT NULL DEFAULT 'local';

      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  },
  // 3: optional username (e.g. "superadmin") as a third way to sign in.
  (db) => {
    db.exec(`
      CREATE TABLE users_new (
        id                   INTEGER PRIMARY KEY,
        name                 TEXT    NOT NULL,
        username             TEXT    UNIQUE COLLATE NOCASE,
        email                TEXT    UNIQUE COLLATE NOCASE,
        phone                TEXT    UNIQUE,
        password_hash        TEXT    NOT NULL,
        role                 TEXT    NOT NULL CHECK (role IN ('parent', 'photographer', 'admin')),
        studio_name          TEXT,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        disabled             INTEGER NOT NULL DEFAULT 0,
        created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
        CHECK (username IS NOT NULL OR email IS NOT NULL OR phone IS NOT NULL)
      );
      INSERT INTO users_new (id, name, email, phone, password_hash, role, studio_name,
                             must_change_password, disabled, created_by, created_at)
        SELECT id, name, email, phone, password_hash, role, studio_name,
               must_change_password, disabled, created_by, created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
    `);
  },
  // 4: invite-only. Families who want in leave their mobile number on a waitlist,
  //    and self sign-up is switched off (the superadmin can turn it back on).
  (db) => {
    db.exec(`
      CREATE TABLE waitlist (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        phone      TEXT    NOT NULL UNIQUE,
        created_at TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO settings (key, value) VALUES ('parent_signup', '0')
        ON CONFLICT(key) DO UPDATE SET value = '0';
    `);
  },
  // 5: messages sent through the Contact us page (kept here, never e-mailed).
  (db) => {
    db.exec(`
      CREATE TABLE contact_messages (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        phone      TEXT    NOT NULL,
        topic      TEXT    NOT NULL,
        message    TEXT    NOT NULL,
        user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        status     TEXT    NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'done')),
        created_at TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX contact_messages_status ON contact_messages (status, created_at);
    `);
  },
  // 6: a pattern for each memory book, chosen alongside its colour theme.
  (db) => {
    db.exec(`ALTER TABLE journals ADD COLUMN pattern TEXT NOT NULL DEFAULT 'plain';`);
  },
  // 7: albums. Each upload by a photographer becomes an album with its own link
  //    to share; the family signs in to open it and download the photos.
  (db) => {
    db.exec(`
      CREATE TABLE albums (
        id              INTEGER PRIMARY KEY,
        token           TEXT    NOT NULL UNIQUE,
        photographer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        assigned_to     TEXT    NOT NULL COLLATE NOCASE,
        title           TEXT    NOT NULL DEFAULT '',
        opened_at       TEXT,
        created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX albums_photographer ON albums (photographer_id, created_at);
      ALTER TABLE photos ADD COLUMN album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL;
      CREATE INDEX idx_photos_album ON photos (album_id);
    `);
  },
  // 8: big uploads arrive one photo at a time, into an album created first.
  (db) => {
    db.exec(`
      ALTER TABLE albums ADD COLUMN caption TEXT NOT NULL DEFAULT '';
      ALTER TABLE albums ADD COLUMN child_id INTEGER REFERENCES children(id) ON DELETE SET NULL;
      ALTER TABLE albums ADD COLUMN taken_on TEXT;
      ALTER TABLE photos ADD COLUMN upload_key TEXT;
      CREATE UNIQUE INDEX idx_photos_upload_key ON photos (album_id, upload_key) WHERE upload_key IS NOT NULL;
    `);
  },
  // 9: the album's name was copied into every photo's caption. It belongs to the album only.
  (db) => {
    db.exec(`
      UPDATE photos SET caption = ''
      WHERE album_id IS NOT NULL AND caption <> ''
        AND EXISTS (SELECT 1 FROM albums a WHERE a.id = photos.album_id AND (photos.caption = a.title OR photos.caption = a.caption));
    `);
  },
  // 10: photographers make journals from an album and send them to the family.
  //     A draft belongs to the photographer (parent_id = made_by); sending hands it to the family's account.
  (db) => {
    db.exec(`
      ALTER TABLE journals ADD COLUMN made_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE journals ADD COLUMN assigned_to TEXT COLLATE NOCASE;
      ALTER TABLE journals ADD COLUMN album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL;
      ALTER TABLE journals ADD COLUMN sent_at TEXT;
      CREATE INDEX idx_journals_made_by ON journals (made_by, sent_at);
    `);
  },
];

function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let v = Math.max(current, 1) + 1; v <= MIGRATIONS.length; v += 1) {
    // Table rebuilds need foreign keys off (SQLite's documented procedure), then a check.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        MIGRATIONS[v - 1](db);
        const broken = db.pragma('foreign_key_check');
        if (broken.length) throw new Error(`Migration ${v} broke foreign keys: ${JSON.stringify(broken[0])}`);
        db.pragma(`user_version = ${v}`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  if (db.pragma('user_version', { simple: true }) === 0) db.pragma('user_version = 1');
  migrate(db);
  return db;
}

module.exports = { openDb };
