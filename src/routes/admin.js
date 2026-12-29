'use strict';

const express = require('express');
const { requireRole } = require('../middleware');
const { R2Backend, UserError } = require('../storage');
const { str, cleanEmail, cleanPhone, tempPassword } = require('../helpers');
const { LOGIN } = require('../accounts');
const { PROVIDERS, AiError } = require('../ai');

module.exports = function adminRoutes({ db, settings, accounts, storage, ai }) {
  const router = express.Router();
  const admin = requireRole('admin');

  const q = {
    counts: db.prepare(`SELECT
        (SELECT COUNT(*) FROM users WHERE role = 'parent') AS parents,
        (SELECT COUNT(*) FROM users WHERE role = 'photographer') AS photographers,
        (SELECT COUNT(*) FROM photos) AS photos,
        (SELECT COUNT(*) FROM photos WHERE storage = 'r2') AS r2_photos,
        (SELECT COUNT(*) FROM journals) AS journals`),
    photographers: db.prepare(`
      SELECT u.*, (SELECT COUNT(*) FROM photos p WHERE p.uploaded_by = u.id) AS photo_count,
             (SELECT COUNT(DISTINCT p.assigned_to) FROM photos p WHERE p.uploaded_by = u.id) AS family_count
      FROM users u WHERE u.role = 'photographer' ORDER BY u.disabled, u.created_at DESC`),
    parents: db.prepare(`
      SELECT u.*, c.name AS created_by_name, c.studio_name AS created_by_studio,
             (SELECT COUNT(*) FROM photos p WHERE p.parent_id = u.id) AS photo_count,
             (SELECT COUNT(*) FROM children ch WHERE ch.parent_id = u.id) AS child_count
      FROM users u LEFT JOIN users c ON c.id = u.created_by
      WHERE u.role = 'parent' AND (@q = '' OR u.name LIKE @like OR u.email LIKE @like OR u.phone LIKE @like)
      ORDER BY u.created_at DESC LIMIT 200`),
    setDisabled: db.prepare('UPDATE users SET disabled = ? WHERE id = ?'),
    waitlist: db.prepare('SELECT * FROM waitlist ORDER BY created_at, id'),
    waitlistEntry: db.prepare('SELECT * FROM waitlist WHERE id = ?'),
    waitlistRemove: db.prepare('DELETE FROM waitlist WHERE id = ?'),
  };

  const loginUrl = (req, role) => `${req.protocol}://${req.get('host')}${LOGIN[role]}`;

  const credentials = (req, res, user, password, heading, back) => {
    res.set('Cache-Control', 'no-store');
    res.render('shared/credentials', {
      title: heading,
      heading,
      person: user,
      identifier: user.phone || user.email,
      password,
      loginUrl: loginUrl(req, user.role),
      back: back || (user.role === 'parent' ? '/admin/parents' : '/admin'),
    });
  };

  // ---------- Dashboard + photographers ----------
  router.get('/admin', admin, (req, res) => {
    res.render('admin/dashboard', {
      title: 'Photographers',
      counts: q.counts.get(),
      photographers: q.photographers.all(),
      storageDriver: storage.active().name,
      form: {},
      error: null,
    });
  });

  router.post('/admin/photographers', admin, (req, res) => {
    const form = {
      name: str(req.body.name, 80),
      studio_name: str(req.body.studio_name, 80),
      email: str(req.body.email, 254),
      phone: str(req.body.phone, 30),
    };
    const email = form.email ? cleanEmail(form.email) : null;
    const phone = form.phone ? cleanPhone(form.phone, settings.get('country_code')) : null;
    const error = !form.name ? 'Please enter the photographer’s name.'
      : form.email && !email ? 'That e-mail address doesn’t look right.'
        : form.phone && !phone ? 'That mobile number doesn’t look right.'
          : !email && !phone ? 'Enter an e-mail address or mobile number they will sign in with.'
            : accounts.conflict({ email, phone });
    if (error) {
      return res.status(400).render('admin/dashboard', {
        title: 'Photographers', counts: q.counts.get(), photographers: q.photographers.all(),
        storageDriver: storage.active().name, form, error,
      });
    }
    const password = tempPassword();
    const { id } = accounts.create({
      name: form.name, email, phone, password, role: 'photographer',
      studioName: form.studio_name || null, mustChange: true, createdBy: req.user.id,
    });
    credentials(req, res, accounts.get(id), password, 'Photographer account created');
  });

  // ---------- Parents ----------
  router.get('/admin/parents', admin, (req, res) => {
    const search = str(req.query.q, 100);
    res.render('admin/parents', {
      title: 'Parents',
      search,
      parents: q.parents.all({ q: search, like: `%${search}%` }),
    });
  });

  // ---------- Waitlist (invite only) ----------
  router.get('/admin/waitlist', admin, (req, res) => {
    res.render('admin/waitlist', { title: 'Waitlist', entries: q.waitlist.all(), signupOpen: settings.bool('parent_signup') });
  });

  // Invite: create the family's account with a temporary password to send them.
  router.post('/admin/waitlist/:id/invite', admin, (req, res) => {
    const entry = q.waitlistEntry.get(Number(req.params.id) || 0);
    if (!entry) return res.redirect('/admin/waitlist');
    if (accounts.conflict({ phone: entry.phone })) {
      q.waitlistRemove.run(entry.id);
      req.flash('success', `${entry.name} already has an account, so they were taken off the waitlist.`);
      return res.redirect('/admin/waitlist');
    }
    const password = tempPassword();
    const id = db.transaction(() => {
      const created = accounts.create({ name: entry.name, phone: entry.phone, password, role: 'parent', mustChange: true, createdBy: req.user.id });
      q.waitlistRemove.run(entry.id);
      return created.id;
    })();
    credentials(req, res, accounts.get(id), password, 'Invite ready', '/admin/waitlist');
  });

  router.post('/admin/waitlist/:id/remove', admin, (req, res) => {
    q.waitlistRemove.run(Number(req.params.id) || 0);
    req.flash('success', 'Removed from the waitlist.');
    res.redirect('/admin/waitlist');
  });

  // ---------- Account actions (any non-admin user) ----------
  const loadTarget = (req, res, next) => {
    req.target = accounts.get(Number(req.params.id) || 0);
    if (!req.target || req.target.role === 'admin') return next('route');
    next();
  };
  const backTo = (user) => (user.role === 'parent' ? '/admin/parents' : '/admin');

  router.post('/admin/users/:id/reset-password', admin, loadTarget, (req, res) => {
    const password = tempPassword();
    accounts.setPassword(req.target.id, password, true);
    credentials(req, res, req.target, password, 'Password reset');
  });

  router.post('/admin/users/:id/toggle', admin, loadTarget, (req, res) => {
    const disable = req.target.disabled ? 0 : 1;
    q.setDisabled.run(disable, req.target.id);
    req.flash('success', `${req.target.name} can ${disable ? 'no longer' : 'now'} sign in.`);
    res.redirect(backTo(req.target));
  });

  // ---------- Settings ----------
  const renderSettings = (res, status, extra = {}) => {
    const cfg = settings.r2Config();
    res.status(status).render('admin/settings', {
      title: 'Settings',
      general: { parent_signup: settings.bool('parent_signup'), country_code: settings.get('country_code') },
      r2: { ...cfg, secretAccessKey: undefined, hasSecret: Boolean(cfg.secretAccessKey) },
      driver: settings.get('storage_driver'),
      activeDriver: storage.active().name,
      storageError: null,
      aiForm: renderSettingsState(),
      aiEnabled: ai.enabled(),
      providers: PROVIDERS,
      aiError: null,
      ...extra,
    });
  };

  router.get('/admin/settings', admin, (req, res) => renderSettings(res, 200));

  router.post('/admin/settings/general', admin, (req, res) => {
    const code = str(req.body.country_code, 4).replace(/\D/g, '');
    settings.setMany({ parent_signup: req.body.parent_signup ? '1' : '0', country_code: code });
    req.flash('success', 'Settings saved.');
    res.redirect('/admin/settings');
  });

  router.post('/admin/settings/storage', admin, async (req, res, next) => {
    try {
      const driver = req.body.driver === 'r2' ? 'r2' : 'local';
      if (driver === 'local') {
        // R2 details are kept so photos already in the bucket keep loading.
        settings.setMany({ storage_driver: 'local' });
        req.flash('success', 'New photos will be stored on this server’s disk. Photos already in R2 still load from there.');
        return res.redirect('/admin/settings');
      }
      const cfg = {
        accountId: str(req.body.r2_account_id, 64).replace(/[^a-f0-9]/gi, ''),
        bucket: str(req.body.r2_bucket, 63),
        accessKeyId: str(req.body.r2_access_key_id, 128),
        // A blank secret field keeps the one already saved.
        secretAccessKey: str(req.body.r2_secret_access_key, 256) || settings.get('r2_secret_access_key'),
        endpoint: str(req.body.r2_endpoint, 200),
      };
      if (cfg.endpoint && !/^https?:\/\/[^\s/]+/i.test(cfg.endpoint)) {
        return renderSettings(res, 400, { driver, storageError: 'The endpoint must start with https://' });
      }
      const values = {
        r2_account_id: cfg.accountId,
        r2_bucket: cfg.bucket,
        r2_access_key_id: cfg.accessKeyId,
        r2_secret_access_key: cfg.secretAccessKey,
        r2_endpoint: cfg.endpoint,
      };

      const typed = { r2: { ...cfg, secretAccessKey: undefined, hasSecret: Boolean(settings.get('r2_secret_access_key')) }, driver };
      if (!R2Backend.isConfigured(cfg)) {
        return renderSettings(res, 400, { ...typed, storageError: 'To use R2, fill in the Account ID, bucket name, Access Key ID and Secret Access Key.' });
      }
      try {
        await new R2Backend(cfg).test();
      } catch (err) {
        // Nothing is saved: show the form again with what was typed (except the secret) so it can be corrected.
        return renderSettings(res, 400, {
          ...typed,
          storageError: `Connection test failed: ${err instanceof UserError ? err.message : 'unexpected error'} Nothing was changed.`,
        });
      }
      settings.setMany({ ...values, storage_driver: 'r2' });
      req.flash('success', 'Connected to Cloudflare R2. New photos will be stored in your bucket.');
      res.redirect('/admin/settings');
    } catch (err) { next(err); }
  });

  router.post('/admin/settings/ai', admin, async (req, res, next) => {
    try {
      const provider = Object.hasOwn(PROVIDERS, req.body.provider) ? req.body.provider : '';
      if (!provider) {
        settings.setMany({ ai_provider: '' });
        req.flash('success', 'AI writing is turned off. Saved keys are kept in case you turn it back on.');
        return res.redirect('/admin/settings');
      }
      const def = PROVIDERS[provider];
      let model = str(req.body[`${provider}_model`], 80).replace(/[^\w.:/-]/g, '') || def.defaultModel;
      if (def.models && !def.models.some((m) => m.id === model)) model = def.defaultModel;
      // A blank key field keeps the key already saved.
      const apiKey = str(req.body[`${provider}_key`], 400).replace(/\s/g, '') || settings.get(`ai_${provider}_key`);

      const current = renderSettingsState();
      const typed = { ...current, provider, [provider]: { model, hasKey: current[provider].hasKey } };
      if (!apiKey) {
        return renderSettings(res, 400, { aiForm: typed, aiError: `Paste your ${def.label} API key.` });
      }
      try {
        await ai.test({ provider, apiKey, model });
      } catch (err) {
        return renderSettings(res, 400, {
          aiForm: typed,
          aiError: `Connection test failed: ${err instanceof AiError ? err.message : 'unexpected error.'} Nothing was changed.`,
        });
      }
      settings.setMany({ ai_provider: provider, [`ai_${provider}_key`]: apiKey, [`ai_${provider}_model`]: model });
      req.flash('success', `Connected to ${def.label}. Parents can now create memory books written with AI.`);
      res.redirect('/admin/settings');
    } catch (err) { next(err); }
  });

  function renderSettingsState() {
    return {
      provider: settings.get('ai_provider'),
      claude: { model: settings.get('ai_claude_model') || PROVIDERS.claude.defaultModel, hasKey: Boolean(settings.get('ai_claude_key')) },
      openai: { model: settings.get('ai_openai_model') || PROVIDERS.openai.defaultModel, hasKey: Boolean(settings.get('ai_openai_key')) },
    };
  }

  return router;
};
