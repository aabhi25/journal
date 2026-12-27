'use strict';

const express = require('express');
const { requireRole, receivePhotos, verifyCsrf } = require('../middleware');
const { ingestUploads, uploadSummary } = require('../ingest');
const { str, intOrNull, cleanEmail, cleanDate } = require('../helpers');

module.exports = function studioRoutes(ctx) {
  const { db, storage } = ctx;
  const router = express.Router();
  const photographer = requireRole('photographer');

  const q = {
    userByEmail: db.prepare('SELECT id, name, role FROM users WHERE email = ?'),
    childrenOf: db.prepare('SELECT id, name, birthdate FROM children WHERE parent_id = ? ORDER BY birthdate, name'),
    childOf: db.prepare('SELECT id FROM children WHERE id = ? AND parent_id = ?'),
    clients: db.prepare(`
      SELECT p.assigned_email AS email, MAX(u.name) AS parent_name, COUNT(*) AS photo_count,
             SUM(p.parent_id IS NULL) AS pending, MAX(p.created_at) AS last_upload,
             MAX(p.id) AS latest_photo_id
      FROM photos p LEFT JOIN users u ON u.id = p.parent_id
      WHERE p.uploaded_by = ?
      GROUP BY p.assigned_email
      ORDER BY last_upload DESC`),
    stats: db.prepare(`SELECT COUNT(*) AS photos, COUNT(DISTINCT assigned_email) AS clients,
                              SUM(source = 'photographer' AND seen = 1) AS viewed
                       FROM photos WHERE uploaded_by = ?`),
    clientPhotos: db.prepare(`
      SELECT p.*, c.name AS child_name FROM photos p LEFT JOIN children c ON c.id = p.child_id
      WHERE p.uploaded_by = ? AND p.assigned_email = ?
      ORDER BY p.created_at DESC, p.id DESC`),
    myPhoto: db.prepare('SELECT * FROM photos WHERE id = ? AND uploaded_by = ?'),
    updatePhoto: db.prepare(`UPDATE photos SET caption = @caption, taken_on = @taken_on, child_id = @child_id,
                               assigned_email = @assigned_email, parent_id = @parent_id, seen = @seen
                             WHERE id = @id`),
    deletePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),
  };

  // When a photo moves to another family, the old family must lose every reference to it.
  const detachFromFamily = db.transaction((photoId) => {
    db.prepare('DELETE FROM journal_page_photos WHERE photo_id = ?').run(photoId);
    db.prepare('UPDATE journals SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(photoId);
    db.prepare('UPDATE children SET avatar_photo_id = NULL WHERE avatar_photo_id = ?').run(photoId);
  });

  /** Resolve an e-mail to a parent account (or none yet). Returns { error } on failure. */
  function resolveClient(rawEmail) {
    const email = cleanEmail(rawEmail);
    if (!email) return { error: 'Please enter the parent’s e-mail address.' };
    const user = q.userByEmail.get(email);
    if (user && user.role !== 'parent') return { error: 'That e-mail belongs to a photographer account, not a parent.' };
    return { email, parent: user || null };
  }

  router.get('/studio', photographer, (req, res) => {
    res.render('studio/dashboard', {
      title: 'Studio',
      clients: q.clients.all(req.user.id),
      stats: q.stats.get(req.user.id),
      prefillEmail: cleanEmail(req.query.email) || '',
    });
  });

  router.get('/studio/lookup', photographer, (req, res) => {
    const email = cleanEmail(req.query.email);
    if (!email) return res.json({ status: 'invalid' });
    const user = q.userByEmail.get(email);
    if (!user) return res.json({ status: 'new' });
    if (user.role !== 'parent') return res.json({ status: 'not-parent' });
    res.json({ status: 'parent', name: user.name, children: q.childrenOf.all(user.id).map(({ id, name }) => ({ id, name })) });
  });

  router.post('/studio/upload', photographer, receivePhotos(storage), verifyCsrf(storage), async (req, res, next) => {
    try {
      const back = (type, message) => {
        storage.discardTemp(req.files);
        req.flash(type, message);
        res.redirect(`/studio?email=${encodeURIComponent(str(req.body.email, 254))}`);
      };
      if (req.uploadError) return back('error', req.uploadError);
      const client = resolveClient(req.body.email);
      if (client.error) return back('error', client.error);
      if (!req.files || !req.files.length) return back('error', 'Please choose at least one photo.');

      let childId = intOrNull(req.body.child_id);
      if (childId && !(client.parent && q.childOf.get(childId, client.parent.id))) childId = null;

      const result = await ingestUploads(ctx, req.files, {
        uploadedBy: req.user.id,
        source: 'photographer',
        parentId: client.parent && client.parent.id,
        assignedEmail: client.email,
        childId,
        caption: str(req.body.caption, 500),
        takenOn: cleanDate(req.body.taken_on),
      });
      const summary = uploadSummary(result);
      if (result.saved.length && !client.parent) {
        summary.message += ` ${client.email} doesn’t have an account yet — the photos will appear as soon as they sign up with this e-mail.`;
      }
      req.flash(summary.type, summary.message);
      res.redirect(`/studio/clients/${encodeURIComponent(client.email)}`);
    } catch (err) { next(err); }
  });

  router.get('/studio/clients/:email', photographer, (req, res, next) => {
    const email = cleanEmail(req.params.email);
    const photos = email ? q.clientPhotos.all(req.user.id, email) : [];
    if (!photos.length) return next();
    const parent = q.userByEmail.get(email);
    const children = parent && parent.role === 'parent' ? q.childrenOf.all(parent.id) : [];
    res.render('studio/client', {
      title: parent ? parent.name : email,
      email,
      parent: parent && parent.role === 'parent' ? parent : null,
      children,
      photos,
    });
  });

  router.post('/studio/photos/:id', photographer, (req, res, next) => {
    const photo = q.myPhoto.get(Number(req.params.id) || 0, req.user.id);
    if (!photo) return next();
    const back = `/studio/clients/${encodeURIComponent(photo.assigned_email)}`;

    const client = resolveClient(req.body.assigned_email || photo.assigned_email);
    if (client.error) { req.flash('error', client.error); return res.redirect(back); }
    const parentId = client.parent ? client.parent.id : null;
    const moved = client.email !== photo.assigned_email;

    let childId = intOrNull(req.body.child_id);
    if (moved || (childId && !(parentId && q.childOf.get(childId, parentId)))) childId = null;

    if (moved) detachFromFamily(photo.id);
    q.updatePhoto.run({
      id: photo.id,
      caption: str(req.body.caption, 500),
      taken_on: cleanDate(req.body.taken_on),
      child_id: childId,
      assigned_email: client.email,
      parent_id: parentId,
      seen: moved ? 0 : photo.seen,
    });
    req.flash('success', moved ? `Photo moved to ${client.email}.` : 'Photo updated.');
    res.redirect(moved ? `/studio/clients/${encodeURIComponent(client.email)}` : back);
  });

  router.post('/studio/photos/:id/delete', photographer, (req, res, next) => {
    const photo = q.myPhoto.get(Number(req.params.id) || 0, req.user.id);
    if (!photo) return next();
    q.deletePhoto.run(photo.id);
    storage.remove(photo);
    req.flash('success', 'Photo deleted.');
    const remaining = q.clientPhotos.all(req.user.id, photo.assigned_email).length;
    res.redirect(remaining ? `/studio/clients/${encodeURIComponent(photo.assigned_email)}` : '/studio');
  });

  return router;
};
