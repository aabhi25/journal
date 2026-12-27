'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const exifr = require('exifr');

const VARIANTS = ['original', 'display', 'thumb'];
const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', tiff: 'tiff', heif: 'avif' };
const EXT_MIME = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', tiff: 'image/tiff', avif: 'image/avif',
};

class Storage {
  constructor(mediaDir) {
    this.root = mediaDir;
    for (const dir of [...VARIANTS, 'tmp']) fs.mkdirSync(path.join(mediaDir, dir), { recursive: true });
    this.tmpDir = path.join(mediaDir, 'tmp');
  }

  pathFor(photo, variant) {
    if (variant === 'original') return path.join(this.root, 'original', `${photo.file_key}.${photo.original_ext}`);
    return path.join(this.root, variant, `${photo.file_key}.webp`);
  }

  mimeFor(photo, variant) {
    return variant === 'original' ? (EXT_MIME[photo.original_ext] || 'application/octet-stream') : 'image/webp';
  }

  /**
   * Validate an uploaded temp file as an image, keep the original, and
   * produce a web-sized copy plus a thumbnail. The derived copies are
   * auto-rotated and stripped of EXIF metadata (including GPS location).
   */
  async ingest(tmpPath) {
    let meta;
    try {
      meta = await sharp(tmpPath).metadata();
    } catch {
      throw new UserError('is not an image we can read');
    }
    const ext = FORMAT_EXT[meta.format];
    if (!ext) throw new UserError(`is a ${meta.format || 'unknown'} file, which is not supported`);

    const key = crypto.randomBytes(16).toString('hex');
    const photo = { file_key: key, original_ext: ext };
    const originalPath = this.pathFor(photo, 'original');
    await fs.promises.rename(tmpPath, originalPath);

    try {
      const base = sharp(originalPath).rotate();
      const display = await base.clone()
        .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(this.pathFor(photo, 'display'));
      await base.clone()
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 76 })
        .toFile(this.pathFor(photo, 'thumb'));
      return { ...photo, width: display.width, height: display.height, taken_on: await readTakenOn(originalPath) };
    } catch (err) {
      this.remove(photo);
      if (err instanceof UserError) throw err;
      throw new UserError('could not be processed (the format may not be supported)');
    }
  }

  remove(photo) {
    for (const v of VARIANTS) fs.rm(this.pathFor(photo, v), { force: true }, () => {});
  }

  discardTemp(files) {
    for (const f of files || []) if (f && f.path) fs.rm(f.path, { force: true }, () => {});
  }
}

class UserError extends Error {}

async function readTakenOn(file) {
  try {
    const exif = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate']);
    const d = exif && (exif.DateTimeOriginal || exif.CreateDate);
    if (d instanceof Date && !Number.isNaN(d.getTime())) {
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
  } catch { /* no EXIF is fine */ }
  return null;
}

module.exports = { Storage, UserError };
