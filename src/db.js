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

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };
