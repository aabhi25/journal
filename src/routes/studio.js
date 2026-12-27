'use strict';

const express = require('express');
const { requireRole, receivePhotos, verifyCsrf } = require('../middleware');
const { ingestUploads, uploadSummary } = require('../ingest');
const { str, intOrNull, cleanEmail, cleanPhone, cleanDate, parseIdentifier, tempPassword } = require('../helpers');
const { LOGIN } = require('../accounts');

const clientUrl = (identifier) => `/studio/clients/${encodeURIComponent(identifier)}`;

module.exports = function studioRoutes(ctx) {
  const { db, storage, settings, accounts } = ctx;
  const router = express.Router();
  const photographer = requireRole('photographer');
  const cc = () => settings.get('country_code');

  const q = {
    childrenOf: db.prepare('SELECT id, name, birthdate FROM children WHERE parent_id = ? ORDER BY birthdate, name'),
    childOf: db.prepare('SELECT id FROM children WHERE id = ? AND parent_id = ?'),
    addChild: db.prepare('INSERT INTO children (parent_id, name) VALUES (?, ?)'),
    deliveries: db.prepare(`
      SELECT p.assigned_to AS identifier, MAX(u.name) AS parent_name, MAX(p.parent_id) AS parent_id,
             COUNT(*) AS photo_count, SUM(p.parent_id IS NULL) AS pending,
             MAX(p.created_at) AS last_activity, MAX(p.id) AS latest_photo_id
      FROM photos p LEFT JOIN users u ON u.id = p.parent_id
      WHERE p.uploaded_by = ?
      GROUP BY p.assigned_to`),
    createdFamilies: db.prepare(`SELECT * FROM users WHERE created_by = ? AND role = 'parent'`),
    stats: db.prepare(`SELECT COUNT(*) AS photos, SUM(seen = 1) AS viewed FROM photos WHERE uploaded_by = ?`),
    clientPhotos: db.prepare(`
      SELECT p.*, c.name AS child_name FROM photos p LEFT JOIN children c ON c.id = p.child_id
      WHERE p.uploaded_by = ? AND p.assigned_to = ?
      ORDER BY p.created_at DESC, p.id DESC`),
    myPhoto: db.prepare('SELECT * FROM photos WHERE id = ? AND uploaded_by = ?'),
    updatePhoto: db.prepare(`UPDATE photos SET caption = @caption, taken_on = @taken_on, child_id = @child_id,
                               assigned_to = @assigned_to, parent_id = @parent_id, seen = @seen
                             WHERE id = @id`),
    deletePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),
  };

  // When a photo moves to another family, the old family must lose every reference to it.
  const detachFromFamily = db.transaction((photoId) => {
    db.prepare('DELETE FROM journal_page_photos WHERE photo_id = ?').run(photoId);
    db.prepare('UPDATE journals SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(photoId);
    db.prepare('UPDATE children SET avatar_photo_id = NULL WHERE avatar_photo_id = ?').run(photoId);
  });

  /**
   * Resolve "mobile number or e-mail" to where photos should be filed.
   * Returns { assignedTo, parent } or { error }.
   */
  function resolveClient(raw) {
    const ident = parseIdentifier(raw, cc());
    if (!ident) return { error: 'Enter the parent’s mobile number or e-mail address.' };
    const user = accounts.find(ident);
    if (user && user.role !== 'parent') return { error: 'That mobile number or e-mail belongs to a staff account, not a parent.' };
    return { assignedTo: user ? accounts.canonical(user) : ident.value, parent: user || null };
  }

  /** Families this photographer has delivered to or created, most recent first. */
  function families(userId) {
    const map = new Map();
    for (const d of q.deliveries.all(userId)) map.set(d.identifier, { ...d, created: false });
    for (const u of q.createdFamilies.all(userId)) {
      const key = accounts.canonical(u);
      const existing = map.get(key);
      if (existing) Object.assign(existing, { created: true, awaitingFirstLogin: Boolean(u.must_change_password), parent_id: u.id });
      else {
        map.set(key, {
          identifier: key, parent_name: u.name, parent_id: u.id, photo_count: 0, pending: 0,
          last_activity: u.created_at, latest_photo_id: null, created: true, awaitingFirstLogin: Boolean(u.must_change_password),
        });
      }
    }
    return [...map.values()].sort((a, b) => String(b.last_activity).localeCompare(String(a.last_activity)));
  }

  const showCredentials = (req, res, parent, password, heading) => {
    res.set('Cache-Control', 'no-store');
    res.render('shared/credentials', {
      title: heading,
      heading,
      person: parent,
      identifier: parent.phone || parent.email,
      password,
      loginUrl: `${req.protocol}://${req.get('host')}${LOGIN.parent}`,
      back: '/studio',
      next: { href: `/studio?client=${encodeURIComponent(accounts.canonical(parent))}`, label: `Upload photos for ${parent.name}` },
    });
  };

  // ---------- Dashboard ----------
  router.get('/studio', photographer, (req, res) => {
    const list = families(req.user.id);
    res.render('studio/dashboard', {
      title: 'Studio',
      families: list,
      stats: { ...q.stats.get(req.user.id), families: list.length },
      prefill: str(req.query.client, 254),
    });
  });

  router.get('/studio/lookup', photographer, (req, res) => {
    const ident = parseIdentifier(req.query.q, cc());
    if (!ident) return res.json({ status: 'invalid' });
    const user = accounts.find(ident);
    if (!user) return res.json({ status: 'new', identifier: ident.value, kind: ident.phone ? 'phone' : 'email' });
    if (user.role !== 'parent') return res.json({ status: 'not-parent' });
    res.json({ status: 'parent', name: user.name, children: q.childrenOf.all(user.id).map(({ id, name }) => ({ id, name })) });
  });

  // ---------- Upload & deliver ----------
  router.post('/studio/upload', photographer, receivePhotos(storage), verifyCsrf(storage), async (req, res, next) => {
    try {
      const back = (type, message) => {
        storage.discardTemp(req.files);
        req.flash(type, message);
        res.redirect(`/studio?client=${encodeURIComponent(str(req.body.client, 254))}`);
      };
      if (req.uploadError) return back('error', req.uploadError);
      const client = resolveClient(req.body.client);
      if (client.error) return back('error', client.error);
      if (!req.files || !req.files.length) return back('error', 'Please choose at least one photo.');

      let childId = intOrNull(req.body.child_id);
      if (childId && !(client.parent && q.childOf.get(childId, client.parent.id))) childId = null;

      const result = await ingestUploads(ctx, req.files, {
        uploadedBy: req.user.id,
        source: 'photographer',
        parentId: client.parent && client.parent.id,
        assignedTo: client.assignedTo,
        childId,
        caption: str(req.body.caption, 500),
        takenOn: cleanDate(req.body.taken_on),
      });
      const summary = uploadSummary(result);
      if (result.saved.length && !client.parent) {
        summary.message += ` There’s no account for ${client.assignedTo} yet — the photos will appear when they sign up, or you can create their account now.`;
      }
      req.flash(summary.type, summary.message);
      res.redirect(clientUrl(client.assignedTo));
    } catch (err) { next(err); }
  });

  // ---------- Create a family account ----------
  router.get('/studio/families/new', photographer, (req, res) => {
    const prefill = parseIdentifier(req.query.for, cc()) || {};
    res.render('studio/family-new', { title: 'Add a family', form: { phone: prefill.phone || '', email: prefill.email || '' }, error: null });
  });

  router.post('/studio/families', photographer, (req, res) => {
    const form = {
      name: str(req.body.name, 80),
      phone: str(req.body.phone, 30),
      email: str(req.body.email, 254),
      children: str(req.body.children, 300),
    };
    const fail = (error) => res.status(400).render('studio/family-new', { title: 'Add a family', form, error });
    const phone = cleanPhone(form.phone, cc());
    const email = form.email ? cleanEmail(form.email) : null;
    if (!form.name) return fail('Please enter the parent’s name.');
    if (!phone) return fail('Please enter a valid mobile number — the parent signs in with it.');
    if (form.email && !email) return fail('That e-mail address doesn’t look right.');
    const conflict = accounts.conflict({ email, phone });
    if (conflict) return fail(`${conflict} You can deliver photos to them directly.`);

    const password = tempPassword();
    const parent = db.transaction(() => {
      const { id } = accounts.create({
        name: form.name, phone, email, password, role: 'parent', mustChange: true, createdBy: req.user.id,
      });
      form.children.split(/[,\n]/).map((n) => n.trim().slice(0, 60)).filter(Boolean).slice(0, 8)
        .forEach((name) => q.addChild.run(id, name));
      return accounts.get(id);
    })();
    showCredentials(req, res, parent, password, 'Family account created');
  });

  // A photographer may reset a password only for families they created who haven't signed in yet.
  router.post('/studio/families/:id/reset-password', photographer, (req, res, next) => {
    const parent = accounts.get(Number(req.params.id) || 0);
    if (!parent || parent.role !== 'parent' || parent.created_by !== req.user.id) return next();
    if (!parent.must_change_password) {
      req.flash('error', `${parent.name} has already chosen their own password. The administrator can reset it if needed.`);
      return res.redirect(clientUrl(accounts.canonical(parent)));
    }
    const password = tempPassword();
    accounts.setPassword(parent.id, password, true);
    showCredentials(req, res, parent, password, 'New temporary password');
  });

  // ---------- One family ----------
  router.get('/studio/clients/:identifier', photographer, (req, res, next) => {
    const ident = parseIdentifier(req.params.identifier, cc());
    if (!ident) return next();
    const user = accounts.find(ident);
    const parent = user && user.role === 'parent' ? user : null;
    const identifier = parent ? accounts.canonical(parent) : ident.value;
    const photos = q.clientPhotos.all(req.user.id, identifier);
    if (!photos.length && !(parent && parent.created_by === req.user.id)) return next();
    res.render('studio/client', {
      title: parent ? parent.name : identifier,
      identifier,
      parent,
      createdByMe: Boolean(parent && parent.created_by === req.user.id),
      children: parent ? q.childrenOf.all(parent.id) : [],
      photos,
    });
  });

  router.post('/studio/photos/:id', photographer, (req, res, next) => {
    const photo = q.myPhoto.get(Number(req.params.id) || 0, req.user.id);
    if (!photo) return next();
    const back = clientUrl(photo.assigned_to);

    const client = resolveClient(req.body.deliver_to || photo.assigned_to);
    if (client.error) { req.flash('error', client.error); return res.redirect(back); }
    const parentId = client.parent ? client.parent.id : null;
    const moved = parentId !== photo.parent_id || (!parentId && client.assignedTo !== photo.assigned_to);

    let childId = intOrNull(req.body.child_id);
    if (moved || (childId && !(parentId && q.childOf.get(childId, parentId)))) childId = null;

    db.transaction(() => {
      if (moved) detachFromFamily(photo.id);
      q.updatePhoto.run({
        id: photo.id,
        caption: str(req.body.caption, 500),
        taken_on: cleanDate(req.body.taken_on),
        child_id: childId,
        assigned_to: client.assignedTo,
        parent_id: parentId,
        seen: moved ? 0 : photo.seen,
      });
    })();
    req.flash('success', moved ? `Photo moved to ${client.parent ? client.parent.name : client.assignedTo}.` : 'Photo updated.');
    res.redirect(clientUrl(client.assignedTo));
  });

  router.post('/studio/photos/:id/delete', photographer, (req, res, next) => {
    const photo = q.myPhoto.get(Number(req.params.id) || 0, req.user.id);
    if (!photo) return next();
    q.deletePhoto.run(photo.id);
    storage.remove(photo);
    req.flash('success', 'Photo deleted.');
    const remaining = q.clientPhotos.all(req.user.id, photo.assigned_to).length;
    const parent = photo.parent_id && accounts.get(photo.parent_id);
    res.redirect(remaining || (parent && parent.created_by === req.user.id) ? clientUrl(photo.assigned_to) : '/studio');
  });

  return router;
};
