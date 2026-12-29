'use strict';

const { UserError } = require('./storage');

// Resizing photos is CPU- and memory-heavy. However many uploads arrive at once, only a few are processed
// at the same time; the rest wait their turn (PHOTO_WORKERS, default 2).
const WORKERS = Math.max(1, Number(process.env.PHOTO_WORKERS) || 2);
let busy = 0;
const waiting = [];
async function inTurn(fn) {
  if (busy < WORKERS) busy += 1;
  else await new Promise((resolve) => waiting.push(resolve)); // the slot is handed over, busy stays the same
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else busy -= 1;
  }
}

// Multer reports multipart filenames as latin1; recover the UTF-8 name.
function fileName(f) {
  const name = Buffer.from(f.originalname || 'photo', 'latin1').toString('utf8');
  return name.slice(0, 200);
}

/**
 * Process uploaded temp files into stored photos.
 * Returns { saved: [ids], failed: ["name — reason"] }.
 */
async function ingestUploads({ db, storage }, files, fields) {
  const insert = db.prepare(`
    INSERT INTO photos (file_key, original_ext, storage, original_name, width, height, uploaded_by, source,
                        parent_id, assigned_to, child_id, caption, taken_on, seen, album_id, upload_key)
    VALUES (@file_key, @original_ext, @storage, @original_name, @width, @height, @uploaded_by, @source,
            @parent_id, @assigned_to, @child_id, @caption, @taken_on, @seen, @album_id, @upload_key)`);

  const saved = [];
  const failed = [];
  for (const f of files || []) {
    const name = fileName(f);
    let info;
    try {
      info = await inTurn(() => storage.ingest(f.path));
      const row = insert.run({
        file_key: info.file_key,
        original_ext: info.original_ext,
        storage: info.storage,
        original_name: name,
        width: info.width,
        height: info.height,
        uploaded_by: fields.uploadedBy,
        source: fields.source,
        parent_id: fields.parentId || null,
        assigned_to: fields.assignedTo || null,
        child_id: fields.childId || null,
        caption: fields.caption || '',
        taken_on: fields.takenOn || info.taken_on || null,
        seen: fields.source === 'parent' ? 1 : 0,
        album_id: fields.albumId || null,
        upload_key: fields.uploadKey || null,
      });
      saved.push(Number(row.lastInsertRowid));
    } catch (err) {
      storage.discardTemp([f]);
      if (info) storage.remove(info);
      if (err instanceof UserError) failed.push(`${name} ${err.message}`);
      else throw err;
    }
  }
  return { saved, failed };
}

function uploadSummary({ saved, failed }) {
  const parts = [];
  if (saved.length) parts.push(`${saved.length} photo${saved.length === 1 ? '' : 's'} uploaded.`);
  if (failed.length) parts.push(`Skipped: ${failed.join('; ')}.`);
  return { type: failed.length ? (saved.length ? 'warning' : 'error') : 'success', message: parts.join(' ') };
}

module.exports = { ingestUploads, uploadSummary, fileName };
