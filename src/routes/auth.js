'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { str, cleanEmail, safeNext } = require('../helpers');

module.exports = function authRoutes({ db, photographerCode }) {
  const router = express.Router();

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.method !== 'POST',
    handler: (req, res) => res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Please wait a few minutes before trying again.',
    }),
  });

  const findByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
  const insertUser = db.prepare(`INSERT INTO users (name, email, password_hash, role, studio_name)
                                 VALUES (@name, @email, @password_hash, @role, @studio_name)`);
  const claimPhotos = db.prepare(`UPDATE photos SET parent_id = ?
                                  WHERE parent_id IS NULL AND assigned_email = ?`);

  const home = (user) => (user.role === 'photographer' ? '/studio' : '/home');

  router.get('/login', (req, res) => {
    if (req.user) return res.redirect(home(req.user));
    res.render('auth/login', { title: 'Sign in', form: {}, error: null, next: safeNext(req.query.next, '') });
  });

  router.post('/login', limiter, (req, res) => {
    const email = str(req.body.email, 254).toLowerCase();
    const user = email && findByEmail.get(email);
    const ok = user && bcrypt.compareSync(String(req.body.password || ''), user.password_hash);
    if (!ok) {
      return res.status(401).render('auth/login', {
        title: 'Sign in', form: { email }, error: 'That e-mail and password do not match.', next: safeNext(req.body.next, ''),
      });
    }
    req.session.userId = user.id;
    res.redirect(safeNext(req.body.next, home(user)));
  });

  router.get('/register', (req, res) => {
    if (req.user) return res.redirect(home(req.user));
    const role = req.query.role === 'photographer' ? 'photographer' : 'parent';
    res.render('auth/register', { title: 'Create account', role, form: {}, error: null });
  });

  router.post('/register', limiter, (req, res) => {
    const role = req.body.role === 'photographer' ? 'photographer' : 'parent';
    const form = {
      name: str(req.body.name, 80),
      email: str(req.body.email, 254),
      studio_name: str(req.body.studio_name, 80),
    };
    const fail = (error) => res.status(400).render('auth/register', { title: 'Create account', role, form, error });

    const email = cleanEmail(form.email);
    const password = String(req.body.password || '');
    if (!form.name) return fail('Please enter your name.');
    if (!email) return fail('Please enter a valid e-mail address.');
    if (password.length < 8) return fail('Your password needs at least 8 characters.');
    if (password !== String(req.body.password_confirm || '')) return fail('The two passwords do not match.');
    if (role === 'photographer' && str(req.body.invite_code, 100) !== photographerCode) {
      return fail('That photographer invite code is not valid.');
    }
    if (findByEmail.get(email)) return fail('An account with that e-mail already exists. Try signing in.');

    const create = db.transaction(() => {
      const { lastInsertRowid } = insertUser.run({
        name: form.name,
        email,
        password_hash: bcrypt.hashSync(password, 11),
        role,
        studio_name: role === 'photographer' ? form.studio_name || null : null,
      });
      const claimed = role === 'parent' ? claimPhotos.run(lastInsertRowid, email).changes : 0;
      return { id: lastInsertRowid, claimed };
    });
    const { id, claimed } = create();

    req.session.userId = Number(id);
    if (claimed) req.flash('success', `Welcome! Your photographer has already shared ${claimed} photo${claimed === 1 ? '' : 's'} with you.`);
    else req.flash('success', `Welcome to Little Moments, ${form.name}!`);
    res.redirect(role === 'photographer' ? '/studio' : '/home');
  });

  router.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  return router;
};
