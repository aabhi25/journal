'use strict';

const crypto = require('crypto');
const multer = require('multer');

const MAX_FILES = 30;
const MAX_FILE_MB = 25;

function loadUser(db) {
  const stmt = db.prepare('SELECT id, name, email, role, studio_name FROM users WHERE id = ?');
  return (req, res, next) => {
    req.user = req.session.userId ? stmt.get(req.session.userId) || null : null;
    if (req.session.userId && !req.user) delete req.session.userId;
    res.locals.user = req.user;
    next();
  };
}

function flash(req, res, next) {
  res.locals.flash = req.session.flash || null;
  if (req.session.flash) delete req.session.flash;
  req.flash = (type, message) => { req.session.flash = { type, message }; };
  next();
}

function csrfToken(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrfToken = req.session.csrf;
  next();
}

function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function verifyCsrf(storage) {
  return (req, res, next) => {
    const sent = (req.body && req.body._csrf) || req.get('x-csrf-token');
    if (tokensMatch(sent, req.session.csrf)) return next();
    if (storage) storage.discardTemp(req.files);
    res.status(403).render('error', {
      title: 'Session expired',
      message: 'Your form expired or was sent from another site. Please go back, refresh the page and try again.',
    });
  };
}

/** CSRF check for every non-multipart POST (multipart routes check after multer parses). */
function csrfForForms(req, res, next) {
  if (req.method === 'POST' && !req.is('multipart/form-data')) return verifyCsrf()(req, res, next);
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    if (role && req.user.role !== role) {
      return res.status(403).render('error', {
        title: 'Not available',
        message: role === 'parent'
          ? 'This page is for parent accounts.'
          : 'This page is for photographer accounts.',
      });
    }
    next();
  };
}

/**
 * Multer for photo uploads: streams to the media tmp dir, then the route
 * validates CSRF and hands each file to storage.ingest(). Errors are
 * attached to req.uploadError so the route can show a friendly message.
 */
function receivePhotos(storage) {
  const upload = multer({
    dest: storage.tmpDir,
    limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES, fields: 50 },
  }).array('photos', MAX_FILES);
  return (req, res, next) => upload(req, res, (err) => {
    if (err) {
      storage.discardTemp(req.files);
      req.files = [];
      req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? `Each photo must be smaller than ${MAX_FILE_MB} MB.`
        : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `You can upload up to ${MAX_FILES} photos at a time.`
          : 'The upload failed. Please try again.';
    }
    next();
  });
}

module.exports = { loadUser, flash, csrfToken, verifyCsrf, csrfForForms, requireRole, receivePhotos, MAX_FILES };
