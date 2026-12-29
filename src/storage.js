'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const exifr = require('exifr');
const {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand,
} = require('@aws-sdk/client-s3');

const VARIANTS = ['original', 'display', 'thumb'];
const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', tiff: 'tiff', heif: 'avif' };
const EXT_MIME = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', tiff: 'image/tiff', avif: 'image/avif',
};

class UserError extends Error {}

/** Files on this server's disk, under DATA_DIR/media. */
class LocalBackend {
  constructor(root) {
    this.name = 'local';
    this.root = root;
  }

  file(key) { return path.join(this.root, key); }

  async put(key, srcFile) {
    const dest = this.file(key);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.rename(srcFile, dest);
  }

  async send(key, res) {
    const file = this.file(key);
    if (!fs.existsSync(file)) return false;
    await new Promise((resolve, reject) => res.sendFile(file, (err) => (err ? reject(err) : resolve())));
    return true;
  }

  async remove(key) { await fs.promises.rm(this.file(key), { force: true }); }

  async read(key) {
    try {
      return await fs.promises.readFile(this.file(key));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
}

/** A private Cloudflare R2 bucket (S3-compatible API). */
class R2Backend {
  constructor({ accountId, bucket, accessKeyId, secretAccessKey, endpoint }) {
    this.name = 'r2';
    this.bucket = bucket;
    this.client = new S3Client({
      region: 'auto',
      endpoint: endpoint || `https://${accountId}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
      // Cloudflare recommends these for compatibility with recent AWS SDK versions.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 3,
    });
  }

  static isConfigured(cfg) {
    return Boolean((cfg.accountId || cfg.endpoint) && cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
  }

  async put(key, srcFile, contentType) {
    const body = await fs.promises.readFile(srcFile);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
    await fs.promises.rm(srcFile, { force: true });
  }

  async send(key, res) {
    let out;
    try {
      out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return false;
      throw err;
    }
    if (out.ContentLength != null) res.set('Content-Length', String(out.ContentLength));
    await new Promise((resolve, reject) => {
      out.Body.on('error', reject);
      res.on('finish', resolve);
      res.on('close', resolve);
      out.Body.pipe(res);
    });
    return true;
  }

  async remove(key) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async read(key) {
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await out.Body.transformToByteArray());
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  /** Write, read back and delete a small object. Throws a readable error on failure. */
  async test() {
    const key = `_little-moments-check/${crypto.randomBytes(8).toString('hex')}.txt`;
    const text = `Little Moments connection check ${new Date().toISOString()}`;
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: text, ContentType: 'text/plain' }));
      const got = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if ((await got.Body.transformToString()) !== text) throw new Error('The test file came back different from what was written.');
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      throw new UserError(describeS3Error(err));
    }
  }
}

function describeS3Error(err) {
  const status = err.$metadata?.httpStatusCode;
  if (err.name === 'NoSuchBucket') return 'That bucket does not exist in this account.';
  if (err.name === 'InvalidAccessKeyId' || err.name === 'SignatureDoesNotMatch' || status === 403 || status === 401) {
    return 'R2 refused the credentials. Check the Access Key ID and Secret, and that the token can read and write this bucket.';
  }
  if (err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED' || err.name === 'TimeoutError') {
    return 'Could not reach R2. Check the Account ID.';
  }
  return err.message || 'The connection test failed.';
}

/**
 * Photo storage. New uploads go to the backend chosen in admin settings;
 * each photo row remembers its backend (photos.storage), so switching from
 * local disk to R2 keeps older photos working.
 */
class Storage {
  constructor(mediaDir, settings) {
    this.settings = settings;
    this.local = new LocalBackend(mediaDir);
    this.tmpDir = path.join(mediaDir, 'tmp');
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.r2Cache = { version: -1, backend: null };
  }

  r2() {
    if (this.r2Cache.version !== this.settings.version) {
      const cfg = this.settings.r2Config();
      this.r2Cache = { version: this.settings.version, backend: R2Backend.isConfigured(cfg) ? new R2Backend(cfg) : null };
    }
    return this.r2Cache.backend;
  }

  /** Where new uploads go. */
  active() {
    return this.settings.get('storage_driver') === 'r2' && this.r2() ? this.r2() : this.local;
  }

  backendFor(photo) { return photo.storage === 'r2' ? this.r2() : this.local; }

  keyFor(photo, variant) {
    return variant === 'original' ? `original/${photo.file_key}.${photo.original_ext}` : `${variant}/${photo.file_key}.webp`;
  }

  mimeFor(photo, variant) {
    return variant === 'original' ? (EXT_MIME[photo.original_ext] || 'application/octet-stream') : 'image/webp';
  }

  /**
   * Validate an uploaded temp file as an image, build a web-sized copy and a
   * thumbnail (auto-rotated, EXIF and GPS stripped), and store all three.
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

    const photo = { file_key: crypto.randomBytes(16).toString('hex'), original_ext: ext };
    const backend = this.active();
    const tmp = { display: `${tmpPath}-display.webp`, thumb: `${tmpPath}-thumb.webp` };
    const stored = [];
    try {
      const base = sharp(tmpPath).rotate();
      const display = await base.clone()
        .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 }).toFile(tmp.display);
      await base.clone()
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 76 }).toFile(tmp.thumb);
      const takenOn = await readTakenOn(tmpPath);

      for (const [variant, file] of [['display', tmp.display], ['thumb', tmp.thumb], ['original', tmpPath]]) {
        await backend.put(this.keyFor(photo, variant), file, this.mimeFor(photo, variant));
        stored.push(variant);
      }
      return { ...photo, storage: backend.name, width: display.width, height: display.height, taken_on: takenOn };
    } catch (err) {
      for (const f of Object.values(tmp)) fs.rm(f, { force: true }, () => {});
      for (const v of stored) backend.remove(this.keyFor(photo, v)).catch(() => {});
      if (err instanceof UserError) throw err;
      if (backend.name === 'r2') {
        console.error('R2 upload failed:', err);
        throw new UserError('could not be saved to cloud storage — please try again or ask the administrator to check the R2 settings');
      }
      throw new UserError('could not be processed (the format may not be supported)');
    }
  }

  /** Stream one variant of a photo to the response. Resolves false if it doesn't exist. */
  async send(photo, variant, res) {
    const backend = this.backendFor(photo);
    if (!backend) return false;
    res.type(this.mimeFor(photo, variant));
    return backend.send(this.keyFor(photo, variant), res);
  }

  /** One variant of a photo as a Buffer, or null if it isn't there. */
  async read(photo, variant) {
    const backend = this.backendFor(photo);
    return backend ? backend.read(this.keyFor(photo, variant)) : null;
  }

  remove(photo) {
    const backend = this.backendFor(photo);
    if (!backend) return;
    for (const v of VARIANTS) {
      backend.remove(this.keyFor(photo, v)).catch((err) => console.error('Could not delete stored file:', err.message));
    }
  }

  discardTemp(files) {
    for (const f of files || []) if (f && f.path) fs.rm(f.path, { force: true }, () => {});
  }
}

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

module.exports = { Storage, R2Backend, UserError };
