'use strict';

const express = require('express');
const { requireRole, receivePhotos, verifyCsrf } = require('../middleware');
const { ingestUploads, uploadSummary } = require('../ingest');
const { str, intOrNull, cleanDate, groupByMonth } = require('../helpers');

const PAGE_SIZE = 120;
const ORDER = 'ORDER BY COALESCE(p.taken_on, date(p.created_at)) DESC, p.id DESC';

module.exports = function familyRoutes(ctx) {
  const { db, storage } = ctx;
  const router = express.Router();
  const parent = requireRole('parent');

  const q = {
    children: db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM photos p WHERE p.child_id = c.id AND p.parent_id = c.parent_id) AS photo_count,
        COALESCE(c.avatar_photo_id,
          (SELECT p.id FROM photos p WHERE p.child_id = c.id AND p.parent_id = c.parent_id ${ORDER} LIMIT 1)) AS cover_id
      FROM children c WHERE c.parent_id = ? ORDER BY c.birthdate IS NULL, c.birthdate, c.name`),
    child: db.prepare('SELECT * FROM children WHERE id = ? AND parent_id = ?'),
    insertChild: db.prepare('INSERT INTO children (parent_id, name, birthdate) VALUES (?, ?, ?)'),
    updateChild: db.prepare('UPDATE children SET name = ?, birthdate = ? WHERE id = ?'),
    deleteChild: db.prepare('DELETE FROM children WHERE id = ?'),
    setAvatar: db.prepare('UPDATE children SET avatar_photo_id = ? WHERE id = ?'),
    newCount: db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE parent_id = ? AND source = 'photographer' AND seen = 0`),
    recentStudio: db.prepare(`
      SELECT p.*, u.studio_name, u.name AS photographer_name FROM photos p JOIN users u ON u.id = p.uploaded_by
      WHERE p.parent_id = ? AND p.source = 'photographer' ORDER BY p.seen, p.created_at DESC, p.id DESC LIMIT 8`),
    recentJournals: db.prepare(`
      SELECT j.*, c.name AS child_name, (SELECT COUNT(*) FROM journal_pages jp WHERE jp.journal_id = j.id) AS page_count
      FROM journals j LEFT JOIN children c ON c.id = j.child_id
      WHERE j.parent_id = ? ORDER BY j.updated_at DESC LIMIT 3`),
    totals: db.prepare(`SELECT COUNT(*) AS photos, SUM(source = 'photographer') AS studio FROM photos WHERE parent_id = ?`),
    photo: db.prepare(`
      SELECT p.*, c.name AS child_name, u.name AS uploader_name, u.studio_name
      FROM photos p LEFT JOIN children c ON c.id = p.child_id JOIN users u ON u.id = p.uploaded_by
      WHERE p.id = ? AND p.parent_id = ?`),
    markSeen: db.prepare('UPDATE photos SET seen = 1 WHERE id = ?'),
    markAllSeen: db.prepare(`UPDATE photos SET seen = 1 WHERE parent_id = ? AND source = 'photographer' AND seen = 0`),
    updatePhoto: db.prepare('UPDATE photos SET caption = ?, taken_on = ?, child_id = ? WHERE id = ?'),
    deletePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),
    neighbours: db.prepare(`SELECT id FROM photos p WHERE p.parent_id = ? ${ORDER}`),
    journalsFor: db.prepare('SELECT id, title FROM journals WHERE parent_id = ? ORDER BY updated_at DESC'),
    pagesWithPhoto: db.prepare(`
      SELECT DISTINCT j.id, j.title FROM journal_page_photos jpp
      JOIN journal_pages jp ON jp.id = jpp.page_id JOIN journals j ON j.id = jp.journal_id
      WHERE jpp.photo_id = ? AND j.parent_id = ?`),
  };

  function loadChild(req, res, next) {
    req.child = q.child.get(Number(req.params.id) || 0, req.user.id);
    if (!req.child) return next('route');
    next();
  }

  function childIdFor(req, raw) {
    const id = intOrNull(raw);
    return id && q.child.get(id, req.user.id) ? id : null;
  }

  // ---------- Dashboard ----------
  router.get('/home', parent, (req, res) => {
    res.render('parent/home', {
      title: 'Home',
      children: q.children.all(req.user.id),
      newCount: q.newCount.get(req.user.id).n,
      studioPhotos: q.recentStudio.all(req.user.id),
      journals: q.recentJournals.all(req.user.id),
      totals: q.totals.get(req.user.id),
    });
  });

  // ---------- Children ----------
  router.get('/children/new', parent, (req, res) => {
    res.render('children/form', { title: 'Add a child', child: null, form: {}, error: null });
  });

  router.post('/children', parent, (req, res) => {
    const form = { name: str(req.body.name, 60), birthdate: cleanDate(req.body.birthdate) };
    if (!form.name) return res.status(400).render('children/form', { title: 'Add a child', child: null, form, error: 'Please enter a name.' });
    const { lastInsertRowid } = q.insertChild.run(req.user.id, form.name, form.birthdate);
    req.flash('success', `${form.name} has been added.`);
    res.redirect(`/children/${lastInsertRowid}`);
  });

  router.get('/children/:id', parent, loadChild, (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const photos = db.prepare(`SELECT p.* FROM photos p WHERE p.parent_id = ? AND p.child_id = ? ${ORDER} LIMIT ? OFFSET ?`)
      .all(req.user.id, req.child.id, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE);
    const journals = db.prepare(`SELECT j.*, (SELECT COUNT(*) FROM journal_pages jp WHERE jp.journal_id = j.id) AS page_count
                                 FROM journals j WHERE j.parent_id = ? AND j.child_id = ? ORDER BY j.updated_at DESC`)
      .all(req.user.id, req.child.id);
    const cover = q.children.all(req.user.id).find((c) => c.id === req.child.id);
    res.render('children/show', {
      title: req.child.name,
      child: req.child,
      coverId: cover && cover.cover_id,
      photoCount: cover ? cover.photo_count : 0,
      groups: groupByMonth(photos.slice(0, PAGE_SIZE)),
      page,
      hasMore: photos.length > PAGE_SIZE,
      journals,
    });
  });

  router.get('/children/:id/edit', parent, loadChild, (req, res) => {
    res.render('children/form', { title: `Edit ${req.child.name}`, child: req.child, form: req.child, error: null });
  });

  router.post('/children/:id', parent, loadChild, (req, res) => {
    const form = { name: str(req.body.name, 60), birthdate: cleanDate(req.body.birthdate) };
    if (!form.name) return res.status(400).render('children/form', { title: 'Edit', child: req.child, form, error: 'Please enter a name.' });
    q.updateChild.run(form.name, form.birthdate, req.child.id);
    req.flash('success', 'Saved.');
    res.redirect(`/children/${req.child.id}`);
  });

  router.post('/children/:id/delete', parent, loadChild, (req, res) => {
    q.deleteChild.run(req.child.id);
    req.flash('success', `${req.child.name}’s profile was removed. Their photos are still in your library.`);
    res.redirect('/home');
  });

  // ---------- Photo library ----------
  router.get('/photos', parent, (req, res, next) => {
    const children = q.children.all(req.user.id);
    const childFilter = req.query.child === 'none' ? 'none' : intOrNull(req.query.child);
    const source = ['parent', 'photographer'].includes(req.query.source) ? req.query.source : '';
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);

    const where = ['p.parent_id = @me'];
    if (childFilter === 'none') where.push('p.child_id IS NULL');
    else if (childFilter) where.push('p.child_id = @child');
    if (source) where.push('p.source = @source');
    const photos = db.prepare(`SELECT p.*, c.name AS child_name FROM photos p LEFT JOIN children c ON c.id = p.child_id
                               WHERE ${where.join(' AND ')} ${ORDER} LIMIT @limit OFFSET @offset`)
      .all({ me: req.user.id, child: childFilter, source, limit: PAGE_SIZE + 1, offset: (page - 1) * PAGE_SIZE });

    // Render the "new" badges first, then clear them once the studio photos have been looked at.
    const html = { title: 'Photos', children, childFilter, source, page, hasMore: photos.length > PAGE_SIZE,
      groups: groupByMonth(photos.slice(0, PAGE_SIZE)) };
    res.render('photos/index', html, (err, out) => {
      if (err) return next(err);
      if (source === 'photographer') q.markAllSeen.run(req.user.id);
      res.send(out);
    });
  });

  router.get('/photos/upload', parent, (req, res) => {
    res.render('photos/upload', { title: 'Upload photos', children: q.children.all(req.user.id), childId: intOrNull(req.query.child) });
  });

  router.post('/photos/upload', parent, receivePhotos(storage), verifyCsrf(storage), async (req, res, next) => {
    try {
      if (req.uploadError || !req.files || !req.files.length) {
        storage.discardTemp(req.files);
        req.flash('error', req.uploadError || 'Please choose at least one photo.');
        return res.redirect('/photos/upload');
      }
      const childId = childIdFor(req, req.body.child_id);
      const result = await ingestUploads(ctx, req.files, {
        uploadedBy: req.user.id,
        source: 'parent',
        parentId: req.user.id,
        childId,
        caption: str(req.body.caption, 500),
        takenOn: cleanDate(req.body.taken_on),
      });
      const summary = uploadSummary(result);
      req.flash(summary.type, summary.message);
      res.redirect(childId ? `/children/${childId}` : '/photos');
    } catch (err) { next(err); }
  });

  function loadPhoto(req, res, next) {
    req.photo = q.photo.get(Number(req.params.id) || 0, req.user.id);
    if (!req.photo) return next('route');
    next();
  }

  router.get('/photos/:id', parent, loadPhoto, (req, res) => {
    const { photo } = req;
    if (!photo.seen) q.markSeen.run(photo.id);
    const ids = q.neighbours.all(req.user.id).map((r) => r.id);
    const i = ids.indexOf(photo.id);
    res.render('photos/show', {
      title: photo.caption || 'Photo',
      photo,
      children: q.children.all(req.user.id),
      journals: q.journalsFor.all(req.user.id),
      inJournals: q.pagesWithPhoto.all(photo.id, req.user.id),
      prevId: i > 0 ? ids[i - 1] : null,
      nextId: i >= 0 && i < ids.length - 1 ? ids[i + 1] : null,
    });
  });

  router.post('/photos/:id', parent, loadPhoto, (req, res) => {
    q.updatePhoto.run(str(req.body.caption, 500), cleanDate(req.body.taken_on), childIdFor(req, req.body.child_id), req.photo.id);
    req.flash('success', 'Photo details saved.');
    res.redirect(`/photos/${req.photo.id}`);
  });

  router.post('/photos/:id/avatar', parent, loadPhoto, (req, res) => {
    if (!req.photo.child_id) { req.flash('error', 'Tag this photo with a child first.'); return res.redirect(`/photos/${req.photo.id}`); }
    q.setAvatar.run(req.photo.id, req.photo.child_id);
    req.flash('success', `Now ${req.photo.child_name}’s profile picture.`);
    res.redirect(`/photos/${req.photo.id}`);
  });

  router.post('/photos/:id/delete', parent, loadPhoto, (req, res) => {
    if (req.photo.uploaded_by !== req.user.id) {
      req.flash('error', 'Photos shared by your photographer can only be removed by them.');
      return res.redirect(`/photos/${req.photo.id}`);
    }
    q.deletePhoto.run(req.photo.id);
    storage.remove(req.photo);
    req.flash('success', 'Photo deleted.');
    res.redirect('/photos');
  });

  return router;
};
