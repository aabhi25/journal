'use strict';

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieSession = require('cookie-session');

const { openDb } = require('./db');
const { Storage } = require('./storage');
const { Settings } = require('./settings');
const { makeAccounts, HOME } = require('./accounts');
const { AiWriter } = require('./ai');
const helpers = require('./helpers');
const mw = require('./middleware');

/**
 * Build the Express app. Options:
 *   dataDir          where app.db and media/ live
 *   sessionSecret    signs the session cookie (and encrypts stored secrets)
 *   secureCookies    set true when served over HTTPS
 *   aiBaseUrls       tests only: { claude, openai } base URLs for a fake AI server
 */
function createApp({ dataDir, sessionSecret, secureCookies = false, loginAttempts = 30, liveReload = false, aiBaseUrls = {} }) {
  const db = openDb(path.join(dataDir, 'app.db'));
  const settings = new Settings(db, sessionSecret);
  const storage = new Storage(path.join(dataDir, 'media'), settings);
  const accounts = makeAccounts(db);
  const ai = new AiWriter(settings, { baseUrls: aiBaseUrls });
  const ctx = { db, storage, settings, accounts, loginAttempts, ai };

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.disable('x-powered-by');

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        'img-src': ["'self'", 'data:', 'blob:'],
        'upgrade-insecure-requests': secureCookies ? [] : null,
      },
    },
  }));
  // A new value each start, added to CSS/JS links so browsers pick up changes after an update.
  const bootId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  app.locals.assetVersion = bootId;
  app.locals.liveReload = liveReload;
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  app.get('/healthz', (req, res) => res.set('Cache-Control', 'no-store').send('ok'));
  if (liveReload) {
    // Open pages poll this; when the id changes (the app restarted after an update) they reload.
    app.get('/__live', (req, res) => res.set('Cache-Control', 'no-store').json({ id: bootId }));
  }
  app.use(express.urlencoded({ extended: false, limit: '200kb' }));
  app.use(cookieSession({
    name: 'lm_session',
    keys: [sessionSecret],
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookies,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  }));

  app.use((req, res, next) => {
    Object.assign(res.locals, helpers, { path: req.path, query: req.query, signupOpen: settings.bool('parent_signup'), aiEnabled: ai.enabled() });
    next();
  });
  app.use(mw.loadUser(db));
  const sidebarCounts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'parent') AS parents,
      (SELECT COUNT(*) FROM users WHERE role = 'photographer') AS photographers,
      (SELECT COUNT(*) FROM waitlist) AS waitlist,
      (SELECT COUNT(*) FROM contact_messages WHERE status = 'new') AS messages`);
  app.use((req, res, next) => {
    if (req.user && req.user.role === 'admin' && !req.user.must_change_password) {
      res.locals.adminShell = true;
      res.locals.sidebar = {
        counts: sidebarCounts.get(),
        storage: storage.active() === storage.local ? 'Server disk' : 'Cloudflare R2',
      };
    }
    next();
  });
  app.use(mw.flash);
  app.use(mw.csrfToken);
  app.use(mw.csrfForForms);
  app.use(mw.forcePasswordChange);

  app.get('/', (req, res) => {
    if (req.user) return res.redirect(HOME[req.user.role]);
    res.render('landing', { title: 'Little Moments' });
  });

  app.use(require('./routes/auth')(ctx));
  app.use(require('./routes/admin')(ctx));
  app.use(require('./routes/media')(ctx));
  app.use(require('./routes/studio')(ctx));
  app.use(require('./routes/family')(ctx));
  app.use(require('./routes/journals')(ctx));
  app.use(require('./routes/contact')(ctx));
  app.use(require('./routes/albums')(ctx));

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Page not found', message: "We couldn't find that page." });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', { title: 'Something went wrong', message: 'Please try again in a moment.' });
  });

  return { app, db, storage, settings, accounts, ai };
}

module.exports = { createApp };
