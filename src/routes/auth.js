'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const { str, cleanPhone, parseIdentifier, safeNext } = require('../helpers');
const { HOME, LOGIN } = require('../accounts');

// The three sign-in pages. Only the parent one is linked from the public site.
const LOGIN_PAGE = {
  path: LOGIN.parent,
  heading: 'Welcome back',
  intro: 'Sign in to Little Moments.',
  label: 'Mobile number',
  placeholder: 'e.g. 98765 43210',
};

// Where a page after sign-in may send each kind of account (so ?next= never
// lands a photographer on an admin page, or a parent on the studio).
const allowedNext = (path, role) => {
  if (!path) return false;
  if (path.startsWith('/account')) return true;
  if (path.startsWith('/admin')) return role === 'admin';
  if (path.startsWith('/studio')) return role === 'photographer';
  return role === 'parent';
};

module.exports = function authRoutes({ db, settings, accounts, loginAttempts }) {
  const router = express.Router();

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: loginAttempts,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Please wait a few minutes before trying again.',
    }),
  });

  const cc = () => settings.get('country_code');

  const page = LOGIN_PAGE;
  const render = (res, status, extra) => res.status(status).render('auth/login', {
    title: 'Sign in', page, form: {}, error: null, next: '', ...extra,
  });

  router.get(page.path, (req, res) => {
    if (req.user) return res.redirect(HOME[req.user.role]);
    render(res, 200, { next: safeNext(req.query.next, '') });
  });

  router.post(page.path, limiter, (req, res) => {
    const identifier = str(req.body.identifier, 254);
    // Mobile numbers, e-mails and usernames are unique across all accounts, so
    // whatever is typed points to one account, whichever kind it is.
    const user = accounts.verify(parseIdentifier(identifier, cc()), req.body.password);
    if (!user) {
      // Same message whatever went wrong, so the page never reveals which accounts exist.
      return render(res, 401, {
        form: { identifier }, error: 'Those details don’t match an account.', next: safeNext(req.body.next, ''),
      });
    }
    req.session.userId = user.id;
    if (user.must_change_password) return res.redirect('/account/password');
    const next = safeNext(req.body.next, '');
    res.redirect(allowedNext(next, user.role) ? next : HOME[user.role]);
  });

  // The old photographer and administrator sign-in addresses still work.
  for (const old of ['/studio/login', '/admin/login']) {
    router.get(old, (req, res) => {
      const next = safeNext(req.query.next, '');
      res.redirect(301, next ? `${page.path}?next=${encodeURIComponent(next)}` : page.path);
    });
    router.post(old, (req, res) => res.redirect(307, page.path));
  }

  router.get('/register', (req, res) => {
    if (req.user) return res.redirect(HOME[req.user.role]);
    res.render('auth/register', { title: 'Create account', form: {}, error: null });
  });

  // Invite only: families leave their name and mobile number on the waitlist.
  const waitlist = {
    find: db.prepare('SELECT id FROM waitlist WHERE phone = ?'),
    add: db.prepare('INSERT INTO waitlist (name, phone) VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET name = excluded.name'),
  };
  router.post('/waitlist', limiter, (req, res) => {
    if (settings.bool('parent_signup')) return res.redirect('/register');
    const form = { name: str(req.body.name, 80), phone: str(req.body.phone, 30) };
    const fail = (error) => res.status(400).render('auth/register', { title: 'Join the waitlist', form, error });
    const phone = form.phone ? cleanPhone(form.phone, cc()) : null;
    if (!form.name) return fail('Please tell us your name.');
    if (!form.phone) return fail('Please enter your mobile number.');
    if (!phone) return fail('That mobile number doesn’t look right.');
    if (accounts.find({ phone })) return fail('You already have an account with this number. Please sign in instead.');
    waitlist.add.run(form.name, phone);
    res.render('auth/register', { title: 'You’re on the list', form: {}, error: null, joined: { name: form.name.split(' ')[0], phone } });
  });

  router.post('/register', limiter, (req, res) => {
    if (!settings.bool('parent_signup')) return res.redirect('/register');
    // Parents sign up and sign in with their mobile number only.
    const form = { name: str(req.body.name, 80), phone: str(req.body.phone, 30) };
    const fail = (error) => res.status(400).render('auth/register', { title: 'Create account', form, error });

    const phone = form.phone ? cleanPhone(form.phone, cc()) : null;
    const password = String(req.body.password || '');
    if (!form.name) return fail('Please enter your name.');
    if (!form.phone) return fail('Please enter your mobile number.');
    if (!phone) return fail('Please enter a valid mobile number.');
    if (password.length < 8) return fail('Your password needs at least 8 characters.');
    if (password !== String(req.body.password_confirm || '')) return fail('The two passwords do not match.');
    const conflict = accounts.conflict({ phone });
    if (conflict) return fail(`${conflict} Try signing in.`);

    const { id, claimed } = accounts.create({ name: form.name, phone, password, role: 'parent' });
    req.session.userId = id;
    req.flash('success', claimed
      ? `Welcome! Your photographer has already shared ${claimed} photo${claimed === 1 ? '' : 's'} with you.`
      : `Welcome to Little Moments, ${form.name}!`);
    res.redirect('/home');
  });

  router.post('/logout', (req, res) => {
    const role = req.user && req.user.role;
    req.session = null;
    res.redirect(role && role !== 'parent' ? LOGIN_PAGE.path : '/');
  });

  // ---------- Account / password ----------
  const signedIn = (req, res, next) => (req.user ? next() : res.redirect('/login'));
  const findHash = db.prepare('SELECT password_hash FROM users WHERE id = ?');

  router.get('/account', signedIn, (req, res) => res.redirect('/account/password'));

  router.get('/account/password', signedIn, (req, res) => {
    res.render('auth/password', { title: 'Your password', error: null });
  });

  router.post('/account/password', signedIn, limiter, (req, res) => {
    const fail = (error) => res.status(400).render('auth/password', { title: 'Your password', error });
    const forced = Boolean(req.user.must_change_password);
    const current = String(req.body.current_password || '');
    const password = String(req.body.password || '');
    if (!forced && !bcrypt.compareSync(current, findHash.get(req.user.id).password_hash)) {
      return fail('Your current password is not right.');
    }
    if (password.length < 8) return fail('Your new password needs at least 8 characters.');
    if (password !== String(req.body.password_confirm || '')) return fail('The two passwords do not match.');
    if (forced && bcrypt.compareSync(password, findHash.get(req.user.id).password_hash)) {
      return fail('Please choose a password different from the temporary one.');
    }
    accounts.setPassword(req.user.id, password, false);
    req.flash('success', forced ? 'Your password is set. Welcome to Little Moments!' : 'Your password has been changed.');
    res.redirect(HOME[req.user.role]);
  });

  return router;
};
