'use strict';

const crypto = require('crypto');
const express = require('express');
const { requireRole, receivePhotos, receiveOnePhoto, verifyCsrf, MAX_FILE_MB } = require('../middleware');
const { ingestUploads, uploadSummary, fileName } = require('../ingest');
const { str, intOrNull, cleanEmail, cleanPhone, cleanDate, parseIdentifier, tempPassword, formatPhone } = require('../helpers');
const { LOGIN } = require('../accounts');

const clientUrl = (identifier) => `/studio/clients/${encodeURIComponent(identifier)}`;
const OTHER = '__other';

module.exports = function studioRoutes(ctx) {
  const { db, storage, settings, accounts } = ctx;
  const router = express.Router();
  const photographer = requireRole('photographer');
  const cc = () => settings.get('country_code');

  const q = {
    childrenOf: db.prepare('SELECT id, name, birthdate FROM children WHERE parent_id = ? ORDER BY birthdate, name'),
    childOf: db.prepare('SELECT id FROM children WHERE id = ? AND parent_id = ?'),
    tagPhoto: db.prepare('UPDATE photos SET child_id = ? WHERE id = ? AND uploaded_by = ?'),
    renameAlbum: db.prepare('UPDATE albums SET title = ? WHERE id = ? AND photographer_id = ?'),
    albumDefaults: db.prepare('UPDATE albums SET child_id = ?, taken_on = ? WHERE id = ? AND photographer_id = ?'),
    addChild: db.prepare('INSERT INTO children (parent_id, name) VALUES (?, ?)'),
    deliveries: db.prepare(`
      SELECT p.assigned_to AS identifier, MAX(u.name) AS parent_name, MAX(p.parent_id) AS parent_id,
             COUNT(*) AS photo_count, SUM(p.parent_id IS NULL) AS pending,
             MAX(p.created_at) AS last_activity, MAX(p.id) AS latest_photo_id
      FROM photos p LEFT JOIN users u ON u.id = p.parent_id
      WHERE p.uploaded_by = ?
      GROUP BY p.assigned_to`),
    createdFamilies: db.prepare(`SELECT * FROM users WHERE created_by = ? AND role = 'parent'`),
    clientPhotos: db.prepare(`
      SELECT p.*, c.name AS child_name FROM photos p LEFT JOIN children c ON c.id = p.child_id
      WHERE p.uploaded_by = ? AND p.assigned_to = ?
      ORDER BY p.created_at DESC, p.id DESC`),
    myPhoto: db.prepare('SELECT * FROM photos WHERE id = ? AND uploaded_by = ?'),
    updatePhoto: db.prepare(`UPDATE photos SET caption = @caption, taken_on = @taken_on, child_id = @child_id,
                               assigned_to = @assigned_to, parent_id = @parent_id, seen = @seen
                             WHERE id = @id`),
    deletePhoto: db.prepare('DELETE FROM photos WHERE id = ?'),

    // Albums: one per upload, each with its own link for the family.
    albumSelect: `
      SELECT a.*, COUNT(p.id) AS photo_count, MAX(p.parent_id) AS parent_id, MAX(u.name) AS parent_name,
             MAX(p.assigned_to) AS family, MIN(p.id) AS cover_id, SUM(p.seen = 1) AS viewed
      FROM albums a LEFT JOIN photos p ON p.album_id = a.id LEFT JOIN users u ON u.id = p.parent_id`,
    insertAlbum: db.prepare('INSERT INTO albums (token, photographer_id, assigned_to, title) VALUES (?, ?, ?, ?)'),
    startAlbum: db.prepare(`INSERT INTO albums (token, photographer_id, assigned_to, title, caption, child_id, taken_on)
                            VALUES (@token, @photographer_id, @assigned_to, @title, @caption, @child_id, @taken_on)`),
    ownAlbum: db.prepare('SELECT * FROM albums WHERE id = ? AND photographer_id = ?'),
    photoByKey: db.prepare('SELECT id FROM photos WHERE album_id = ? AND upload_key = ?'),
    // An album whose upload was abandoned before a single photo arrived.
    dropEmptyAlbums: db.prepare(`DELETE FROM albums WHERE photographer_id = ? AND created_at < datetime('now', '-1 day')
                                 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.album_id = albums.id)`),
    dropAlbumIfEmpty: db.prepare(`DELETE FROM albums WHERE id = ? AND photographer_id = ?
                                  AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.album_id = albums.id)`),
    setAlbum: db.prepare('UPDATE photos SET album_id = ? WHERE id = ? AND uploaded_by = ?'),
    albumPhotos: db.prepare(`
      SELECT p.*, c.name AS child_name FROM photos p LEFT JOIN children c ON c.id = p.child_id
      WHERE p.album_id = ? AND p.uploaded_by = ? ORDER BY p.id`),
    albumCount: db.prepare('SELECT COUNT(*) AS n FROM albums a WHERE photographer_id = ? AND EXISTS (SELECT 1 FROM photos p WHERE p.album_id = a.id)'),
    journalCount: db.prepare('SELECT COUNT(*) AS n FROM journals WHERE made_by = ?'),
  };
  q.albums = db.prepare(`${q.albumSelect} WHERE a.photographer_id = ? GROUP BY a.id HAVING COUNT(p.id) > 0 ORDER BY a.created_at DESC, a.id DESC`);
  q.album = db.prepare(`${q.albumSelect} WHERE a.id = ? AND a.photographer_id = ? GROUP BY a.id`);
  q.familyAlbums = db.prepare(`${q.albumSelect} WHERE a.photographer_id = ? AND a.id IN
      (SELECT album_id FROM photos WHERE uploaded_by = ? AND assigned_to = ? AND album_id IS NOT NULL)
      GROUP BY a.id ORDER BY a.created_at DESC, a.id DESC`);

  // Every photo a photographer delivers lives in an album. Photos from before albums existed, or moved here
  // from another family, are filed into that family's "Earlier photos" album.
  const loose = db.prepare(`SELECT assigned_to, COUNT(*) AS n, MIN(created_at) AS first FROM photos
                            WHERE uploaded_by = ? AND source = 'photographer' AND album_id IS NULL GROUP BY assigned_to`);
  const earlierAlbum = db.prepare(`SELECT id FROM albums WHERE photographer_id = ? AND assigned_to = ? AND title = 'Earlier photos'
                                   ORDER BY id LIMIT 1`);
  const insertEarlier = db.prepare(`INSERT INTO albums (token, photographer_id, assigned_to, title, created_at)
                                    VALUES (?, ?, ?, 'Earlier photos', ?)`);
  const fileInto = db.prepare(`UPDATE photos SET album_id = ? WHERE uploaded_by = ? AND assigned_to = ?
                               AND source = 'photographer' AND album_id IS NULL`);
  const fileLoosePhotos = db.transaction((userId) => {
    for (const g of loose.all(userId)) {
      const found = earlierAlbum.get(userId, g.assigned_to);
      const albumId = found ? found.id
        : Number(insertEarlier.run(crypto.randomBytes(12).toString('base64url'), userId, g.assigned_to, g.first).lastInsertRowid);
      fileInto.run(albumId, userId, g.assigned_to);
    }
  });

  // When a photo moves to another family, the old family must lose every reference to it.
  const detachFromFamily = db.transaction((photoId) => {
    db.prepare('DELETE FROM journal_page_photos WHERE photo_id = ?').run(photoId);
    db.prepare('UPDATE journals SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(photoId);
    db.prepare('UPDATE children SET avatar_photo_id = NULL WHERE avatar_photo_id = ?').run(photoId);
    db.prepare('UPDATE photos SET album_id = NULL WHERE id = ?').run(photoId);
  });

  /**
   * Resolve "mobile number or e-mail" to where photos should be filed.
   * Returns { assignedTo, parent } or { error }.
   */
  function resolveClient(raw) {
    const ident = parseIdentifier(raw, cc());
    if (!ident) return { error: 'Choose a family, or enter the parent’s mobile number.' };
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

  const origin = (req) => `${req.protocol}://${req.get('host')}`;
  const albumUrl = (req, album) => `${origin(req)}/a/${album.token}`;

  /** A ready-to-send WhatsApp message with the album link, when the family has a mobile number. */
  function whatsappLink(req, album, family, parent) {
    const phone = (parent && parent.phone) || (String(family || '').startsWith('+') ? family : null);
    if (!phone) return null;
    const first = parent ? parent.name.split(' ')[0] : '';
    const studio = req.user.studio_name || req.user.name;
    const text = `Hi${first ? ` ${first}` : ''}! Your photos from ${studio} are ready: ${albumUrl(req, album)}\n`
      + 'Sign in to Little Moments with your mobile number to see and download them.';
    return `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
  }

  // Every studio page uses the sidebar.
  router.use('/studio', (req, res, next) => {
    if (req.user && req.user.role === 'photographer' && !req.user.must_change_password) {
      res.locals.studioShell = true;
      if (req.method === 'GET') fileLoosePhotos(req.user.id);
      res.locals.sidebar = {
        counts: { families: families(req.user.id).length, albums: q.albumCount.get(req.user.id).n, journals: q.journalCount.get(req.user.id).n },
      };
    }
    next();
  });

  const showCredentials = (req, res, parent, password, heading) => {
    res.set('Cache-Control', 'no-store');
    res.render('shared/credentials', {
      title: heading,
      heading,
      person: parent,
      identifier: parent.phone || parent.email,
      password,
      loginUrl: `${origin(req)}${LOGIN.parent}`,
      back: '/studio',
      next: { href: `/studio/upload?client=${encodeURIComponent(accounts.canonical(parent))}`, label: `Upload photos for ${parent.name}` },
    });
  };

  const renderFamilies = (req, res, status, extra = {}) => {
    const list = families(req.user.id);
    res.status(status).render('studio/families', {
      title: 'Families',
      families: list,
      albumCount: q.albumCount.get(req.user.id).n,
      form: {},
      error: null,
      openAdd: Boolean(req.query.add),
      ...extra,
    });
  };

  // ---------- Families ----------
  router.get('/studio', photographer, (req, res) => {
    // Old links to the upload form ("/studio?client=…") go to the upload page.
    if (req.query.client) return res.redirect(`/studio/upload?client=${encodeURIComponent(str(req.query.client, 254))}`);
    const prefill = parseIdentifier(req.query.for, cc()) || {};
    renderFamilies(req, res, 200, { form: { phone: prefill.phone ? formatPhone(prefill.phone) : '', email: prefill.email || '' }, openAdd: Boolean(req.query.add || req.query.for) });
  });

  router.get('/studio/families/new', photographer, (req, res) => {
    const forId = str(req.query.for, 254);
    res.redirect(forId ? `/studio?for=${encodeURIComponent(forId)}` : '/studio?add=1');
  });

  router.post('/studio/families', photographer, (req, res) => {
    const form = {
      name: str(req.body.name, 80),
      phone: str(req.body.phone, 30),
      email: str(req.body.email, 254),
      children: str(req.body.children, 300),
    };
    const fail = (error) => renderFamilies(req, res, 400, { form, error, openAdd: true });
    const phone = cleanPhone(form.phone, cc());
    const email = form.email ? cleanEmail(form.email) : null;
    if (!form.name) return fail('Please enter the parent’s name.');
    if (!phone) return fail('Please enter a valid mobile number. The parent signs in with it.');
    if (form.email && !email) return fail('That e-mail address doesn’t look right.');
    const conflict = accounts.conflict({ email, phone });
    if (conflict) return fail(`${conflict} You can upload photos for them directly: choose “Someone not listed” on the Upload page.`);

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

  router.get('/studio/lookup', photographer, (req, res) => {
    const ident = parseIdentifier(req.query.q, cc());
    if (!ident) return res.json({ status: 'invalid' });
    const user = accounts.find(ident);
    if (!user) return res.json({ status: 'new', identifier: ident.value, kind: ident.phone ? 'phone' : 'email' });
    if (user.role !== 'parent') return res.json({ status: 'not-parent' });
    res.json({ status: 'parent', name: user.name, children: q.childrenOf.all(user.id).map(({ id, name }) => ({ id, name })) });
  });

  // ---------- Upload ----------
  router.get('/studio/upload', photographer, (req, res) => {
    const list = families(req.user.id);
    const wanted = str(req.query.client, 254);
    const ident = wanted ? parseIdentifier(wanted, cc()) : null;
    const known = ident && list.find((f) => f.identifier === ident.value || f.identifier === wanted);
    const addTo = req.query.album ? q.album.get(Number(req.query.album) || 0, req.user.id) : null;
    const addToParent = addTo ? resolveClient(addTo.family || addTo.assigned_to).parent : null;
    res.render('studio/upload', {
      title: addTo ? `Add photos to ${addTo.title}` : 'Upload photos',
      addTo,
      addToFamily: addTo ? (addToParent ? addToParent.name : formatPhone(addTo.family || addTo.assigned_to)) : '',
      addToChildren: addToParent ? q.childrenOf.all(addToParent.id) : [],
      maxFileMb: MAX_FILE_MB,
      families: list,
      selected: known ? known.identifier : (wanted ? OTHER : ''),
      other: known ? '' : wanted,
      OTHER,
    });
  });

  router.post('/studio/upload', photographer, receivePhotos(storage), verifyCsrf(storage), async (req, res, next) => {
    try {
      const target = req.body.album ? q.ownAlbum.get(Number(req.body.album) || 0, req.user.id) : null;
      const raw = target ? target.assigned_to
        : (req.body.client === OTHER ? str(req.body.client_other, 254) : str(req.body.client, 254));
      const back = (type, message) => {
        storage.discardTemp(req.files);
        req.flash(type, message);
        res.redirect(target ? `/studio/upload?album=${target.id}` : `/studio/upload${raw ? `?client=${encodeURIComponent(raw)}` : ''}`);
      };
      if (req.uploadError) return back('error', req.uploadError);
      const client = resolveClient(raw);
      if (client.error) return back('error', client.error);
      if (!req.files || !req.files.length) return back('error', 'Please choose at least one photo.');

      let childId = intOrNull(req.body.child_id);
      if (childId && !(client.parent && q.childOf.get(childId, client.parent.id))) childId = null;
      const caption = str(req.body.caption, 500);

      const result = await ingestUploads(ctx, req.files, {
        uploadedBy: req.user.id,
        source: 'photographer',
        parentId: client.parent && client.parent.id,
        assignedTo: client.assignedTo,
        childId,
        caption: '',
        takenOn: cleanDate(req.body.taken_on),
      });
      const summary = uploadSummary(result);
      if (!result.saved.length) {
        req.flash(summary.type, summary.message);
        return res.redirect(`/studio/upload?client=${encodeURIComponent(raw)}`);
      }

      if (target) {
        db.transaction(() => result.saved.forEach((id) => q.setAlbum.run(target.id, id, req.user.id)))();
        req.flash(summary.type, `${summary.message.replace('uploaded.', 'added to the album.')}`);
        return res.redirect(`/studio/albums/${target.id}`);
      }
      const title = caption || `Photos from ${req.user.studio_name || req.user.name}`;
      const albumId = db.transaction(() => {
        const { lastInsertRowid } = q.insertAlbum.run(crypto.randomBytes(12).toString('base64url'), req.user.id, client.assignedTo, title.slice(0, 120));
        result.saved.forEach((id) => q.setAlbum.run(lastInsertRowid, id, req.user.id));
        return Number(lastInsertRowid);
      })();
      req.flash(summary.type, `${summary.message} Your album is ready to share.`);
      res.redirect(`/studio/albums/${albumId}`);
    } catch (err) { next(err); }
  });

  // ---------- Background uploads: start an album, send photos one at a time, then finish ----------
  router.post('/studio/albums', photographer, (req, res) => {
    const raw = req.body.client === OTHER ? str(req.body.client_other, 254) : str(req.body.client, 254);
    const client = resolveClient(raw);
    if (client.error) return res.status(400).json({ error: client.error });
    let childId = intOrNull(req.body.child_id);
    if (childId && !(client.parent && q.childOf.get(childId, client.parent.id))) childId = null;
    const caption = str(req.body.caption, 500);
    const title = (caption || `Photos from ${req.user.studio_name || req.user.name}`).slice(0, 120);
    q.dropEmptyAlbums.run(req.user.id);
    const { lastInsertRowid } = q.startAlbum.run({
      token: crypto.randomBytes(12).toString('base64url'),
      photographer_id: req.user.id,
      assigned_to: client.assignedTo,
      title,
      caption,
      child_id: childId,
      taken_on: cleanDate(req.body.taken_on),
    });
    const id = Number(lastInsertRowid);
    res.json({
      id,
      family: client.parent ? client.parent.name : formatPhone(client.assignedTo),
      photosUrl: `/studio/albums/${id}/photos`,
      doneUrl: `/studio/albums/${id}/done`,
    });
  });

  router.post('/studio/albums/:id/more', photographer, (req, res) => {
    const album = q.album.get(Number(req.params.id) || 0, req.user.id);
    if (!album) return res.status(404).json({ error: 'This album no longer exists.' });
    const client = resolveClient(album.family || album.assigned_to);
    if (client.error) return res.status(400).json({ error: client.error });
    let childId = intOrNull(req.body.child_id);
    if (childId && !(client.parent && q.childOf.get(childId, client.parent.id))) childId = null;
    // These apply to the photos sent next, like the choices made when the album was started.
    q.albumDefaults.run(childId, cleanDate(req.body.taken_on), album.id, req.user.id);
    res.json({
      id: album.id,
      title: album.title,
      family: client.parent ? client.parent.name : formatPhone(client.assignedTo),
      photosUrl: `/studio/albums/${album.id}/photos`,
      doneUrl: `/studio/albums/${album.id}/done`,
    });
  });

  router.post('/studio/albums/:id/rename', photographer, (req, res, next) => {
    const album = q.ownAlbum.get(Number(req.params.id) || 0, req.user.id);
    if (!album) return next();
    const title = str(req.body.title, 120);
    if (!title) { req.flash('error', 'Give the album a name.'); return res.redirect(`/studio/albums/${album.id}?rename=1`); }
    q.renameAlbum.run(title, album.id, req.user.id);
    req.flash('success', 'Album renamed.');
    res.redirect(`/studio/albums/${album.id}`);
  });

  router.post('/studio/albums/:id/photos', photographer, receiveOnePhoto(storage), verifyCsrf(storage), async (req, res, next) => {
    const file = req.file;
    const discard = () => { if (file) storage.discardTemp([file]); };
    try {
      const album = q.ownAlbum.get(Number(req.params.id) || 0, req.user.id);
      if (!album) { discard(); return res.status(404).json({ error: 'This album no longer exists.' }); }
      if (req.uploadError) return res.status(req.uploadErrorStatus).json({ error: req.uploadError });
      if (!file) return res.status(400).json({ error: 'No photo was sent.' });

      // The browser retries when a connection drops; the key makes sure a photo is only saved once.
      const key = str(req.body.key, 300) || null;
      const already = key && q.photoByKey.get(album.id, key);
      if (already) { discard(); return res.json({ id: already.id, duplicate: true }); }

      // Looked up again for every photo, so a parent who signs up mid-upload gets the rest straight away.
      const client = resolveClient(album.assigned_to);
      if (client.error) { discard(); return res.status(400).json({ error: client.error }); }
      const childId = album.child_id && client.parent && q.childOf.get(album.child_id, client.parent.id) ? album.child_id : null;

      let result;
      try {
        result = await ingestUploads(ctx, [file], {
          uploadedBy: req.user.id,
          source: 'photographer',
          parentId: client.parent && client.parent.id,
          assignedTo: client.assignedTo,
          childId,
          caption: '',
          takenOn: album.taken_on,
          albumId: album.id,
          uploadKey: key,
        });
      } catch (err) {
        const again = key && err.code === 'SQLITE_CONSTRAINT_UNIQUE' && q.photoByKey.get(album.id, key);
        if (again) return res.json({ id: again.id, duplicate: true });
        throw err;
      }
      if (!result.saved.length) {
        const reason = (result.failed[0] || '').slice(fileName(file).length + 1) || 'could not be saved';
        return res.status(422).json({ error: reason });
      }
      res.json({ id: result.saved[0] });
    } catch (err) {
      discard();
      next(err);
    }
  });

  router.post('/studio/albums/:id/done', photographer, (req, res) => {
    const album = q.album.get(Number(req.params.id) || 0, req.user.id);
    if (!album) return res.status(404).json({ error: 'This album no longer exists.' });
    const failed = Math.min(100000, Math.max(0, Number(req.body.failed) || 0));
    if (req.body.mode === 'more') {
      const added = Math.min(100000, Math.max(0, Number(req.body.added) || 0));
      const parts = [added ? `${added} photo${added === 1 ? '' : 's'} added to the album.` : 'No photos were added.'];
      if (failed) parts.push(`${failed} couldn’t be uploaded.`);
      req.flash(failed || !added ? (added ? 'warning' : 'error') : 'success', parts.join(' '));
      return res.json({ next: `/studio/albums/${album.id}` });
    }
    if (!album.photo_count) {
      q.dropAlbumIfEmpty.run(album.id, req.user.id);
      req.flash('error', 'No photos were uploaded, so no album was made.');
      return res.json({ next: `/studio/upload?client=${encodeURIComponent(album.family || album.assigned_to)}` });
    }
    const n = album.photo_count;
    const parts = [`${n} photo${n === 1 ? '' : 's'} uploaded.`];
    if (failed) parts.push(`${failed} couldn’t be uploaded.`);
    parts.push('Your album is ready to share.');
    req.flash(failed ? 'warning' : 'success', parts.join(' '));
    res.json({ next: `/studio/albums/${album.id}` });
  });

  // ---------- Albums ----------
  router.get('/studio/albums', photographer, (req, res) => {
    fileLoosePhotos(req.user.id);
    const albums = q.albums.all(req.user.id).map((a) => ({ ...a, url: albumUrl(req, a) }));
    res.render('studio/albums', { title: 'Albums', albums });
  });

  router.get('/studio/albums/:id', photographer, (req, res, next) => {
    const album = q.album.get(Number(req.params.id) || 0, req.user.id);
    if (!album) return next();
    const parent = album.parent_id ? accounts.get(album.parent_id) : null;
    const family = album.family || album.assigned_to;
    const photos = q.albumPhotos.all(album.id, req.user.id);
    res.render('studio/album', {
      title: album.title,
      album,
      url: albumUrl(req, album),
      family,
      parent,
      createdByMe: Boolean(parent && parent.created_by === req.user.id),
      whatsapp: whatsappLink(req, album, family, parent),
      photos,
      children: parent ? q.childrenOf.all(parent.id) : [],
      editing: photos.find((p) => p.id === Number(req.query.edit)) || null,
      renaming: Boolean(req.query.rename),
      back: `/studio/albums/${album.id}`,
    });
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
    fileLoosePhotos(req.user.id);
    res.render('studio/client', {
      title: parent ? parent.name : identifier,
      identifier,
      parent,
      createdByMe: Boolean(parent && parent.created_by === req.user.id),
      children: parent ? q.childrenOf.all(parent.id) : [],
      albums: q.familyAlbums.all(req.user.id, req.user.id, identifier).map((a) => ({ ...a, url: albumUrl(req, a) })),
      photoCount: photos.length,
    });
  });

  // Where to return after editing: only one of this photographer's album pages.
  const backTo = (v) => (/^\/studio\/albums\/\d+$/.test(String(v || '')) ? String(v) : null);
  const albumOrList = (back, userId) => {
    const album = q.album.get(Number(back.split('/').pop()), userId);
    return album && album.photo_count ? back : '/studio/albums';
  };

  // Several photos at once: tag who is in them, or delete them.
  router.post('/studio/photos/bulk', photographer, (req, res) => {
    const back = backTo(req.body.back);
    const ids = [].concat(req.body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 5000);
    const photos = ids.map((id) => q.myPhoto.get(id, req.user.id)).filter(Boolean);
    const done = (type, message) => { req.flash(type, message); res.redirect(back ? albumOrList(back, req.user.id) : '/studio'); };
    if (!photos.length) return done('error', 'Select one or more photos first.');
    const n = photos.length;
    const count = `${n} photo${n === 1 ? '' : 's'}`;

    if (req.body.action === 'delete') {
      db.transaction(() => photos.forEach((p) => q.deletePhoto.run(p.id)))();
      photos.forEach((p) => storage.remove(p));
      return done('success', `${count} deleted.`);
    }
    if (req.body.action !== 'tag') return done('error', 'Choose what to do with the selected photos.');

    const parentIds = [...new Set(photos.map((p) => p.parent_id))];
    if (parentIds.length !== 1 || !parentIds[0]) {
      return done('error', 'Children can only be tagged once the family has an account, and for one family at a time.');
    }
    const parent = accounts.get(parentIds[0]);
    let childId = null;
    let childName = '';
    if (req.body.child_id === '__new') {
      childName = str(req.body.new_child, 80);
      if (!childName) return done('error', 'Type the child’s name to add them.');
      if (!parent || parent.created_by !== req.user.id) return done('error', 'Only the family can add children to their account.');
      childId = Number(q.addChild.run(parent.id, childName).lastInsertRowid);
    } else if (req.body.child_id) {
      const child = q.childrenOf.all(parent.id).find((c) => c.id === Number(req.body.child_id));
      if (!child) return done('error', 'That child isn’t part of this family.');
      childId = child.id;
      childName = child.name;
    }
    db.transaction(() => photos.forEach((p) => q.tagPhoto.run(childId, p.id, req.user.id)))();
    done('success', childId ? `${count} tagged as ${childName}.` : `${count} no longer tagged.`);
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
    if (moved) fileLoosePhotos(req.user.id);
    req.flash('success', moved ? `Photo moved to ${client.parent ? client.parent.name : client.assignedTo}.` : 'Photo updated.');
    const fromAlbum = !moved && backTo(req.body.back);
    res.redirect(fromAlbum ? `${fromAlbum}#photo-${photo.id}` : `${clientUrl(client.assignedTo)}${moved ? '' : `#photo-${photo.id}`}`);
  });

  router.post('/studio/photos/:id/delete', photographer, (req, res, next) => {
    const photo = q.myPhoto.get(Number(req.params.id) || 0, req.user.id);
    if (!photo) return next();
    q.deletePhoto.run(photo.id);
    storage.remove(photo);
    req.flash('success', 'Photo deleted.');
    const album = backTo(req.body.back);
    if (album) return res.redirect(albumOrList(album, req.user.id));
    const remaining = q.clientPhotos.all(req.user.id, photo.assigned_to).length;
    const parent = photo.parent_id && accounts.get(photo.parent_id);
    res.redirect(remaining || (parent && parent.created_by === req.user.id) ? clientUrl(photo.assigned_to) : '/studio');
  });

  return router;
};
