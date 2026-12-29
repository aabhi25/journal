'use strict';

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { requireRole } = require('../middleware');
const { str, cleanPhone } = require('../helpers');

/** What people can write to us about. The keys are stored with each message. */
const TOPICS = {
  question: 'A general question',
  account: 'Help with my account or signing in',
  photos: 'Photos or memory books',
  photographer: 'I’m a photographer',
  privacy: 'Privacy or my data',
  other: 'Something else',
};

const MAX_MESSAGE = 2000;

/**
 * Contact us: a public form whose messages are saved in the database (never
 * e-mailed), and the superadmin's inbox for reading and resolving them.
 */
module.exports = function contactRoutes({ db, settings, loginAttempts }) {
  const router = express.Router();
  const admin = requireRole('admin');

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Math.max(5, Math.floor(loginAttempts / 3)),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).render('error', {
      title: 'Too many messages',
      message: 'Thanks for getting in touch. Please wait a few minutes before sending another message.',
    }),
  });

  const q = {
    insert: db.prepare(`INSERT INTO contact_messages (name, phone, topic, message, user_id)
                        VALUES (@name, @phone, @topic, @message, @user_id)`),
    list: db.prepare(`SELECT m.*, u.role AS user_role FROM contact_messages m
                      LEFT JOIN users u ON u.id = m.user_id
                      WHERE @status = 'all' OR m.status = @status
                      ORDER BY m.created_at DESC, m.id DESC LIMIT 500`),
    counts: db.prepare(`SELECT
        SUM(status = 'new') AS new, SUM(status = 'done') AS done, COUNT(*) AS all_
      FROM contact_messages`),
    setStatus: db.prepare('UPDATE contact_messages SET status = ? WHERE id = ?'),
    remove: db.prepare('DELETE FROM contact_messages WHERE id = ?'),
  };

  const blankForm = (user) => ({
    name: user ? user.name : '',
    phone: user && user.phone ? user.phone : '',
    topic: '',
    message: '',
  });
  const render = (res, status, extra) => res.status(status).render('contact', {
    title: 'Contact us', topics: TOPICS, maxMessage: MAX_MESSAGE, error: null, sent: null, ...extra,
  });

  router.get('/contact', (req, res) => {
    const topic = Object.hasOwn(TOPICS, req.query.topic) ? req.query.topic : '';
    render(res, 200, { form: { ...blankForm(req.user), topic } });
  });

  router.post('/contact', limiter, (req, res) => {
    const form = {
      name: str(req.body.name, 80),
      phone: str(req.body.phone, 30),
      topic: Object.hasOwn(TOPICS, req.body.topic) ? req.body.topic : '',
      message: String(req.body.message || '').replace(/\r\n/g, '\n').trim().slice(0, MAX_MESSAGE),
    };
    const fail = (error) => render(res, 400, { form, error });

    // A field people never see: bots fill it in, so pretend it worked and keep nothing.
    if (str(req.body.website, 200)) return render(res, 200, { form: blankForm(req.user), sent: { name: form.name.split(' ')[0] } });

    const phone = form.phone ? cleanPhone(form.phone, settings.get('country_code')) : null;
    if (!form.name) return fail('Please tell us your name.');
    if (!form.phone) return fail('Please enter your mobile number so we can reply.');
    if (!phone) return fail('That mobile number doesn’t look right.');
    if (!form.topic) return fail('Please choose what your message is about.');
    if (form.message.length < 10) return fail('Please write a little more so we can help.');

    q.insert.run({ ...form, phone, user_id: req.user ? req.user.id : null });
    render(res, 200, { form: blankForm(req.user), sent: { name: form.name.split(' ')[0] } });
  });

  // ---------- Superadmin inbox ----------
  router.get('/admin/messages', admin, (req, res) => {
    const status = ['new', 'done', 'all'].includes(req.query.status) ? req.query.status : 'new';
    const counts = q.counts.get();
    res.render('admin/messages', {
      title: 'Messages',
      status,
      counts: { new: counts.new || 0, done: counts.done || 0, all: counts.all_ || 0 },
      messages: q.list.all({ status }),
      topics: TOPICS,
    });
  });

  const back = (req) => `/admin/messages${['done', 'all'].includes(req.body.from) ? `?status=${req.body.from}` : ''}`;

  router.post('/admin/messages/:id/status', admin, (req, res) => {
    const status = req.body.status === 'done' ? 'done' : 'new';
    q.setStatus.run(status, Number(req.params.id) || 0);
    req.flash('success', status === 'done' ? 'Marked as done.' : 'Moved back to New.');
    res.redirect(back(req));
  });

  router.post('/admin/messages/:id/delete', admin, (req, res) => {
    q.remove.run(Number(req.params.id) || 0);
    req.flash('success', 'Message deleted.');
    res.redirect(back(req));
  });

  return router;
};

module.exports.TOPICS = TOPICS;
