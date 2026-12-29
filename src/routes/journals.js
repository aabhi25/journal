'use strict';

const express = require('express');
const { requireRole } = require('../middleware');
const { str, intOrNull, cleanDate, ageOn, formatDate, formatPhone, parseIdentifier, THEMES, PATTERNS } = require('../helpers');
const { AiError, MAX_PHOTOS, planPages } = require('../ai');

const MAX_PAGE_PHOTOS = 6;
const PICKER_LIMIT = 600;

/** Up to `max` photos spread evenly across the list (all of them if there are fewer). */
function spread(photos, max) {
  if (photos.length <= max) return photos;
  const step = photos.length / max;
  return Array.from({ length: max }, (_, i) => photos[Math.floor(i * step)]);
}

module.exports = function journalRoutes({ db, storage, ai, settings, accounts }) {
  const router = express.Router();
  const parent = requireRole('parent');
  const photographer = requireRole('photographer');

  const journalSelect = `
    SELECT j.*, c.name AS child_name, c.birthdate AS child_birthdate,
           CASE WHEN j.sent_at IS NOT NULL THEN COALESCE(s.studio_name, s.name) END AS gift_from
    FROM journals j LEFT JOIN children c ON c.id = j.child_id LEFT JOIN users s ON s.id = j.made_by`;
  const coverExpr = `COALESCE(j.cover_photo_id, (SELECT jpp.photo_id FROM journal_pages jp JOIN journal_page_photos jpp ON jpp.page_id = jp.id
                                    WHERE jp.journal_id = j.id ORDER BY jp.position, jpp.position LIMIT 1))`;
  const q = {
    list: db.prepare(`
      SELECT j.*, c.name AS child_name,
        CASE WHEN j.sent_at IS NOT NULL THEN COALESCE(s.studio_name, s.name) END AS gift_from,
        (SELECT COUNT(*) FROM journal_pages jp WHERE jp.journal_id = j.id) AS page_count,
        ${coverExpr} AS cover_id
      FROM journals j LEFT JOIN children c ON c.id = j.child_id LEFT JOIN users s ON s.id = j.made_by
      WHERE j.parent_id = ? ORDER BY j.updated_at DESC`),
    journal: db.prepare(`${journalSelect} WHERE j.id = ? AND j.parent_id = ?`),
    children: db.prepare('SELECT id, name FROM children WHERE parent_id = ? ORDER BY birthdate, name'),
    child: db.prepare('SELECT id FROM children WHERE id = ? AND parent_id = ?'),
    insert: db.prepare('INSERT INTO journals (parent_id, child_id, title, subtitle, theme, pattern) VALUES (?, ?, ?, ?, ?, ?)'),
    update: db.prepare(`UPDATE journals SET title = ?, subtitle = ?, child_id = ?, theme = ?, pattern = ?, cover_photo_id = ?,
                        updated_at = datetime('now') WHERE id = ?`),
    touch: db.prepare(`UPDATE journals SET updated_at = datetime('now') WHERE id = ?`),
    remove: db.prepare('DELETE FROM journals WHERE id = ?'),
    pages: db.prepare('SELECT * FROM journal_pages WHERE journal_id = ? ORDER BY position, id'),
    page: db.prepare('SELECT * FROM journal_pages WHERE id = ? AND journal_id = ?'),
    pagePhotos: db.prepare(`SELECT p.* FROM journal_page_photos jpp JOIN photos p ON p.id = jpp.photo_id
                            WHERE jpp.page_id = ? ORDER BY jpp.position`),
    nextPosition: db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS pos FROM journal_pages WHERE journal_id = ?'),
    insertPage: db.prepare('INSERT INTO journal_pages (journal_id, position, title, memory_date, body) VALUES (?, ?, ?, ?, ?)'),
    updatePage: db.prepare('UPDATE journal_pages SET title = ?, memory_date = ?, body = ? WHERE id = ?'),
    deletePage: db.prepare('DELETE FROM journal_pages WHERE id = ?'),
    setPosition: db.prepare('UPDATE journal_pages SET position = ? WHERE id = ?'),
    clearPagePhotos: db.prepare('DELETE FROM journal_page_photos WHERE page_id = ?'),
    addPagePhoto: db.prepare('INSERT INTO journal_page_photos (page_id, photo_id, position) VALUES (?, ?, ?)'),
    ownPhoto: db.prepare('SELECT id, caption, taken_on FROM photos WHERE id = ? AND parent_id = ?'),
    pickerPhotos: db.prepare(`SELECT p.id, p.child_id, p.caption, p.taken_on, p.created_at FROM photos p WHERE p.parent_id = ?
                              ORDER BY COALESCE(p.taken_on, date(p.created_at)) DESC, p.id DESC LIMIT ${PICKER_LIMIT}`),
    childFull: db.prepare('SELECT id, name, birthdate FROM children WHERE id = ? AND parent_id = ?'),
    photoFull: db.prepare(`SELECT p.*, c.name AS child_name, c.birthdate AS child_birthdate
                           FROM photos p LEFT JOIN children c ON c.id = p.child_id WHERE p.id = ? AND p.parent_id = ?`),
    setCover: db.prepare('UPDATE journals SET cover_photo_id = ? WHERE id = ?'),
    journalPhotoIds: db.prepare(`SELECT DISTINCT jpp.photo_id AS id FROM journal_pages jp
                                 JOIN journal_page_photos jpp ON jpp.page_id = jp.id WHERE jp.journal_id = ?`),

    // Photographers: journals they make from an album, then send to the family.
    studioDraft: db.prepare(`${journalSelect} WHERE j.id = ? AND j.made_by = ? AND j.sent_at IS NULL`),
    studioAny: db.prepare(`${journalSelect} WHERE j.id = ? AND j.made_by = ?`),
    studioList: db.prepare(`
      SELECT j.*, c.name AS child_name, a.title AS album_title,
        (SELECT COUNT(*) FROM journal_pages jp WHERE jp.journal_id = j.id) AS page_count,
        ${coverExpr} AS cover_id
      FROM journals j LEFT JOIN children c ON c.id = j.child_id LEFT JOIN albums a ON a.id = j.album_id
      WHERE j.made_by = ? ORDER BY j.sent_at IS NOT NULL, COALESCE(j.sent_at, j.updated_at) DESC, j.id DESC`),
    studioInsert: db.prepare(`INSERT INTO journals (parent_id, child_id, title, subtitle, theme, pattern, made_by, assigned_to, album_id)
                              VALUES (@me, @child_id, @title, @subtitle, @theme, @pattern, @me, @assigned_to, @album_id)`),
    familyPhotos: db.prepare(`SELECT p.id, p.child_id, p.caption, p.taken_on, p.created_at FROM photos p
                              WHERE p.uploaded_by = @me AND (p.assigned_to = @ident OR p.parent_id = @pid)
                              ORDER BY COALESCE(p.taken_on, date(p.created_at)) DESC, p.id DESC LIMIT ${PICKER_LIMIT}`),
    familyPhoto: db.prepare(`SELECT id FROM photos WHERE id = @id AND uploaded_by = @me AND (assigned_to = @ident OR parent_id = @pid)`),
    myAlbums: db.prepare(`
      SELECT a.id, a.title, a.created_at, COUNT(p.id) AS photo_count, MAX(p.assigned_to) AS family, MAX(u.name) AS parent_name
      FROM albums a JOIN photos p ON p.album_id = a.id LEFT JOIN users u ON u.id = p.parent_id
      WHERE a.photographer_id = ? GROUP BY a.id ORDER BY a.created_at DESC, a.id DESC`),
    albumPhotos: db.prepare(`SELECT p.*, c.name AS child_name, c.birthdate AS child_birthdate
                             FROM photos p LEFT JOIN children c ON c.id = p.child_id
                             WHERE p.album_id = ? AND p.uploaded_by = ?
                             ORDER BY COALESCE(p.taken_on, date(p.created_at)), p.id`),
    send: db.prepare(`UPDATE journals SET parent_id = ?, sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`),
    dropHiddenPhotos: db.prepare(`DELETE FROM journal_page_photos WHERE page_id IN (SELECT id FROM journal_pages WHERE journal_id = ?)
                                  AND photo_id IN (SELECT id FROM photos WHERE parent_id IS NOT ?)`),
    dropHiddenCover: db.prepare(`UPDATE journals SET cover_photo_id = NULL WHERE id = ?
                                 AND cover_photo_id IN (SELECT id FROM photos WHERE parent_id IS NOT ?)`),
    dropForeignChild: db.prepare(`UPDATE journals SET child_id = NULL WHERE id = ?
                                  AND child_id NOT IN (SELECT id FROM children WHERE parent_id = ?)`),
  };

  const themeFor = (raw) => (Object.hasOwn(THEMES, raw) ? raw : 'classic');
  const patternFor = (raw) => (Object.hasOwn(PATTERNS, raw) ? raw : 'plain');
  const withPhotos = (pages) => pages.map((p) => ({ ...p, photos: q.pagePhotos.all(p.id) }));

  /** The family a photographer's journal is for: { ident, parent, name }. */
  function familyOf(ident) {
    const user = accounts.find(parseIdentifier(ident || '', settings.get('country_code')));
    const parentUser = user && user.role === 'parent' ? user : null;
    return { ident, parent: parentUser, name: parentUser ? parentUser.name : formatPhone(ident) };
  }

  /**
   * Write a book with the AI provider: photos are arranged into pages by date,
   * and each page gets a title and a short story. Returns { groups, book }.
   */
  async function writeWithAi(photos, child, about) {
    const groups = planPages(photos);
    const pages = await Promise.all(groups.map(async (g) => {
      // The page's child: the book's child, or the one every photo on the page is tagged with.
      const tagged = g.photos.every((p) => p.child_id && p.child_id === g.photos[0].child_id) ? g.photos[0] : null;
      const who = child ? { name: child.name, birthdate: child.birthdate } : tagged ? { name: tagged.child_name, birthdate: tagged.child_birthdate } : null;
      const images = [];
      for (const p of g.photos) {
        const data = await storage.read(p, 'thumb');
        if (data) images.push({ data, mime: 'image/webp' });
      }
      return {
        date: formatDate(g.date),
        childName: who ? who.name : '',
        ageLabel: who && g.date ? ageOn(who.birthdate, g.date) : '',
        captions: g.photos.map((p) => p.caption).filter(Boolean),
        images,
      };
    }));
    const book = await ai.writeBook({ pages, about, childName: child ? child.name : '' });
    return { groups, book };
  }

  /**
   * The book editor, the same for parents and photographers. `scope` says whose
   * journals, children and photos the signed-in person may use.
   */
  function editor({ prefix, guard, view, scope }) {
    const loadJournal = (req, res, next) => {
      req.journal = scope.find(req, Number(req.params.id) || 0);
      if (!req.journal) return next('route');
      next();
    };
    const loadPage = (req, res, next) => {
      req.page = q.page.get(Number(req.params.pageId) || 0, req.journal.id);
      if (!req.page) return next('route');
      next();
    };
    const childIdFor = (req, raw) => {
      const id = intOrNull(raw);
      return id && scope.childOk(req, id) ? id : null;
    };
    const savePagePhotos = (req, pageId, rawIds) => {
      const ids = [].concat(rawIds || []).map(intOrNull).filter(Boolean);
      const unique = [...new Set(ids)].filter((id) => scope.photoOk(req, id)).slice(0, MAX_PAGE_PHOTOS);
      q.clearPagePhotos.run(pageId);
      unique.forEach((id, i) => q.addPagePhoto.run(pageId, id, i));
    };

    router.get(`${prefix}/:id`, guard, loadJournal, (req, res) => {
      const pages = withPhotos(q.pages.all(req.journal.id));
      const inBook = q.journalPhotoIds.all(req.journal.id).map((r) => r.id);
      const library = scope.library(req);
      // Cover choices: photos already in the book first, then recent photos of the child (or the library).
      const coverChoices = [
        ...library.filter((p) => inBook.includes(p.id)),
        ...library.filter((p) => !inBook.includes(p.id) && (!req.journal.child_id || p.child_id === req.journal.child_id)),
      ].slice(0, 24);
      if (req.journal.cover_photo_id && !coverChoices.some((p) => p.id === req.journal.cover_photo_id)) {
        coverChoices.unshift({ id: req.journal.cover_photo_id });
      }
      res.render('journals/edit', {
        title: req.journal.title,
        journal: req.journal,
        pages,
        children: scope.children(req),
        coverChoices,
        family: req.family || null,
      });
    });

    router.post(`${prefix}/:id`, guard, loadJournal, (req, res) => {
      const title = str(req.body.title, 120) || req.journal.title;
      const coverId = intOrNull(req.body.cover_photo_id);
      q.update.run(
        title,
        str(req.body.subtitle, 200),
        childIdFor(req, req.body.child_id),
        themeFor(req.body.theme),
        patternFor(req.body.pattern),
        coverId && scope.photoOk(req, coverId) ? coverId : null,
        req.journal.id,
      );
      req.flash('success', 'Book details saved.');
      res.redirect(`${prefix}/${req.journal.id}`);
    });

    router.post(`${prefix}/:id/delete`, guard, loadJournal, (req, res) => {
      q.remove.run(req.journal.id);
      req.flash('success', `“${req.journal.title}” was deleted. ${view.keepNote}`);
      res.redirect(view.listUrl);
    });

    router.get(`${prefix}/:id/read`, guard, (req, res, next) => {
      const journal = (scope.findForRead || scope.find)(req, Number(req.params.id) || 0);
      if (!journal) return next();
      const canEdit = scope.canEdit ? scope.canEdit(journal) : true;
      let pages = withPhotos(q.pages.all(journal.id));
      // A book that was sent on: show only the photos this person may still see.
      if (!canEdit && scope.visible) pages = pages.map((p) => ({ ...p, photos: p.photos.filter((ph) => scope.visible(req, ph)) }));
      res.render('journals/read', { title: journal.title, journal, pages, canEdit });
    });

    // ---------- Pages ----------
    const renderPageForm = (req, res, page, selected, error) => {
      res.status(error ? 400 : 200).render('journals/page-form', {
        title: page.id ? 'Edit page' : 'New page',
        journal: req.journal,
        page,
        selected,
        library: scope.library(req),
        maxPhotos: MAX_PAGE_PHOTOS,
        error,
      });
    };

    router.get(`${prefix}/:id/pages/new`, guard, loadJournal, (req, res) => {
      renderPageForm(req, res, { title: '', memory_date: '', body: '' }, [], null);
    });

    router.post(`${prefix}/:id/pages`, guard, loadJournal, (req, res) => {
      const title = str(req.body.title, 120);
      const body = str(req.body.body, 5000);
      const photoIds = [].concat(req.body.photo_ids || []);
      if (!title && !body && !photoIds.length) {
        return renderPageForm(req, res, { title, memory_date: req.body.memory_date, body }, [], 'Add a title, a story or at least one photo.');
      }
      db.transaction(() => {
        const { pos } = q.nextPosition.get(req.journal.id);
        const { lastInsertRowid } = q.insertPage.run(req.journal.id, pos, title, cleanDate(req.body.memory_date), body);
        savePagePhotos(req, lastInsertRowid, photoIds);
        q.touch.run(req.journal.id);
      })();
      req.flash('success', 'Page added.');
      res.redirect(`${prefix}/${req.journal.id}#pages`);
    });

    router.get(`${prefix}/:id/pages/:pageId/edit`, guard, loadJournal, loadPage, (req, res) => {
      renderPageForm(req, res, req.page, q.pagePhotos.all(req.page.id).map((p) => p.id), null);
    });

    router.post(`${prefix}/:id/pages/:pageId`, guard, loadJournal, loadPage, (req, res) => {
      db.transaction(() => {
        q.updatePage.run(str(req.body.title, 120), cleanDate(req.body.memory_date), str(req.body.body, 5000), req.page.id);
        savePagePhotos(req, req.page.id, req.body.photo_ids);
        q.touch.run(req.journal.id);
      })();
      req.flash('success', 'Page saved.');
      res.redirect(`${prefix}/${req.journal.id}#page-${req.page.id}`);
    });

    router.post(`${prefix}/:id/pages/:pageId/delete`, guard, loadJournal, loadPage, (req, res) => {
      q.deletePage.run(req.page.id);
      q.touch.run(req.journal.id);
      req.flash('success', 'Page removed.');
      res.redirect(`${prefix}/${req.journal.id}#pages`);
    });

    router.post(`${prefix}/:id/pages/:pageId/move`, guard, loadJournal, loadPage, (req, res) => {
      const pages = q.pages.all(req.journal.id);
      const i = pages.findIndex((p) => p.id === req.page.id);
      const j = req.body.dir === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < pages.length) {
        [pages[i], pages[j]] = [pages[j], pages[i]];
        db.transaction(() => pages.forEach((p, idx) => q.setPosition.run(idx + 1, p.id)))();
        q.touch.run(req.journal.id);
      }
      res.redirect(`${prefix}/${req.journal.id}#page-${req.page.id}`);
    });
  }

  const parentView = {
    base: '/journals', listUrl: '/journals', listLabel: 'Memory books', studio: false,
    keepNote: 'Your photos are still in your library.',
  };
  const studioView = {
    base: '/studio/journals', listUrl: '/studio/journals', listLabel: 'Journals', studio: true,
    keepNote: 'The photos are still in their albums.',
  };

  // ---------- Parents: their own memory books ----------
  router.use('/journals', (req, res, next) => { res.locals.jv = parentView; next(); });

  router.get('/journals', parent, (req, res) => {
    res.render('journals/index', { title: 'Memory books', journals: q.list.all(req.user.id) });
  });

  router.get('/journals/new', parent, (req, res) => {
    res.render('journals/new', {
      title: 'New memory book',
      children: q.children.all(req.user.id),
      form: { child_id: intOrNull(req.query.child), theme: 'classic', pattern: 'plain' },
      error: null,
    });
  });

  const parentChildId = (req, raw) => {
    const id = intOrNull(raw);
    return id && q.child.get(id, req.user.id) ? id : null;
  };

  router.post('/journals', parent, (req, res) => {
    const form = {
      title: str(req.body.title, 120),
      subtitle: str(req.body.subtitle, 200),
      child_id: parentChildId(req, req.body.child_id),
      theme: themeFor(req.body.theme),
      pattern: patternFor(req.body.pattern),
    };
    if (!form.title) {
      return res.status(400).render('journals/new', {
        title: 'New memory book', children: q.children.all(req.user.id), form, error: 'Please give your book a title.',
      });
    }
    const { lastInsertRowid } = q.insert.run(req.user.id, form.child_id, form.title, form.subtitle, form.theme, form.pattern);
    req.flash('success', 'Your memory book is ready. Add the first page!');
    res.redirect(`/journals/${lastInsertRowid}`);
  });

  // ---------- Create with AI ----------
  const renderAiForm = (req, res, form, error) => {
    res.status(error ? 400 : 200).render('journals/ai', {
      title: 'Create with AI',
      children: q.children.all(req.user.id),
      library: q.pickerPhotos.all(req.user.id),
      form,
      maxPhotos: MAX_PHOTOS,
      providerLabel: ai.providerLabel(),
      error,
    });
  };

  router.get('/journals/ai', parent, (req, res) => {
    if (!ai.enabled()) return res.redirect('/journals/new');
    renderAiForm(req, res, { child_id: parentChildId(req, req.query.child), theme: 'classic', pattern: 'plain', about: '', photo_ids: [] }, null);
  });

  router.post('/journals/ai', parent, async (req, res, next) => {
    if (!ai.enabled()) return res.redirect('/journals/new');
    const form = {
      child_id: parentChildId(req, req.body.child_id),
      theme: themeFor(req.body.theme),
      pattern: patternFor(req.body.pattern),
      about: str(req.body.about, 200),
      photo_ids: [...new Set([].concat(req.body.photo_ids || []).map(intOrNull).filter(Boolean))],
    };
    try {
      const photos = form.photo_ids.map((id) => q.photoFull.get(id, req.user.id)).filter(Boolean);
      if (!photos.length) return renderAiForm(req, res, form, 'Choose at least one photo for your book.');
      if (photos.length > MAX_PHOTOS) return renderAiForm(req, res, form, `Choose up to ${MAX_PHOTOS} photos for one book.`);
      const child = form.child_id ? q.childFull.get(form.child_id, req.user.id) : null;
      const { groups, book } = await writeWithAi(photos, child, form.about);
      let journalId;
      db.transaction(() => {
        const title = book.title || form.about || (child ? `${child.name}’s memory book` : 'Our memory book');
        journalId = q.insert.run(req.user.id, form.child_id, title, book.subtitle, form.theme, form.pattern).lastInsertRowid;
        groups.forEach((g, i) => {
          const pageId = q.insertPage.run(journalId, i + 1, book.pages[i].title, g.date, book.pages[i].story).lastInsertRowid;
          g.photos.forEach((p, k) => q.addPagePhoto.run(pageId, p.id, k));
        });
        q.setCover.run(groups[0].photos[0].id, journalId);
      })();
      req.flash('success', `Your book is written: ${groups.length} page${groups.length === 1 ? '' : 's'}. Read it through and change anything you like.`);
      res.redirect(`/journals/${journalId}`);
    } catch (err) {
      if (err instanceof AiError) return renderAiForm(req, res, form, err.message);
      next(err);
    }
  });

  // "Add to book" from a photo's page: creates a page pre-filled from the photo.
  router.post('/journals/quick-add', parent, (req, res, next) => {
    const journal = q.journal.get(intOrNull(req.body.journal_id) || 0, req.user.id);
    const photo = q.ownPhoto.get(intOrNull(req.body.photo_id) || 0, req.user.id);
    if (!journal || !photo) return next();
    let pageId;
    db.transaction(() => {
      const { pos } = q.nextPosition.get(journal.id);
      pageId = q.insertPage.run(journal.id, pos, photo.caption.slice(0, 120), photo.taken_on, '').lastInsertRowid;
      q.addPagePhoto.run(pageId, photo.id, 0);
      q.touch.run(journal.id);
    })();
    req.flash('success', `Added to “${journal.title}”. Write down the memory behind it!`);
    res.redirect(`/journals/${journal.id}/pages/${pageId}/edit`);
  });

  editor({
    prefix: '/journals',
    guard: parent,
    view: parentView,
    scope: {
      find: (req, id) => q.journal.get(id, req.user.id),
      children: (req) => q.children.all(req.user.id),
      childOk: (req, id) => Boolean(q.child.get(id, req.user.id)),
      library: (req) => q.pickerPhotos.all(req.user.id),
      photoOk: (req, id) => Boolean(q.ownPhoto.get(id, req.user.id)),
    },
  });

  // ---------- Photographers: make a journal from an album, then send it to the family ----------
  router.use('/studio/journals', (req, res, next) => { res.locals.jv = studioView; next(); });

  router.get('/studio/journals', photographer, (req, res) => {
    const journals = q.studioList.all(req.user.id).map((j) => ({ ...j, family: familyOf(j.assigned_to) }));
    res.render('studio/journals', { title: 'Journals', journals });
  });

  const renderMakeForm = (req, res, form, error) => {
    const albums = q.myAlbums.all(req.user.id).map((a) => ({ ...a, familyName: a.parent_name || formatPhone(a.family) }));
    res.status(error ? 400 : 200).render('studio/journal-new', {
      title: 'Make a journal',
      albums,
      form,
      maxPhotos: MAX_PHOTOS,
      aiOn: ai.enabled(),
      providerLabel: ai.enabled() ? ai.providerLabel() : '',
      error,
    });
  };

  router.get('/studio/journals/new', photographer, (req, res) => {
    renderMakeForm(req, res, {
      album_id: intOrNull(req.query.album), title: '', subtitle: '', theme: 'classic', pattern: 'plain',
      start: ai.enabled() ? 'ai' : 'layout', about: '',
    }, null);
  });

  router.post('/studio/journals', photographer, async (req, res, next) => {
    const form = {
      album_id: intOrNull(req.body.album_id),
      title: str(req.body.title, 120),
      subtitle: str(req.body.subtitle, 200),
      theme: themeFor(req.body.theme),
      pattern: patternFor(req.body.pattern),
      start: ['ai', 'layout', 'empty'].includes(req.body.start) ? req.body.start : 'layout',
      about: str(req.body.about, 200),
    };
    if (form.start === 'ai' && !ai.enabled()) form.start = 'layout';
    try {
      const album = q.myAlbums.all(req.user.id).find((a) => a.id === form.album_id);
      if (!album) return renderMakeForm(req, res, form, 'Choose the album to make the journal from.');
      const all = q.albumPhotos.all(album.id, req.user.id);
      const photos = form.start === 'empty' ? [] : spread(all, MAX_PHOTOS);
      // Whose book: the child every chosen photo is tagged with, if there is one.
      const childId = photos.length && photos.every((p) => p.child_id && p.child_id === photos[0].child_id) ? photos[0].child_id : null;
      const child = childId ? { name: photos[0].child_name, birthdate: photos[0].child_birthdate } : null;

      let groups = form.start === 'empty' ? [] : planPages(photos);
      let book = null;
      if (form.start === 'ai') ({ groups, book } = await writeWithAi(photos, child, form.about || album.title));

      let journalId;
      db.transaction(() => {
        journalId = Number(q.studioInsert.run({
          me: req.user.id,
          child_id: childId,
          title: form.title || (book && book.title) || album.title || 'Our memory book',
          subtitle: form.subtitle || (book && book.subtitle) || '',
          theme: form.theme,
          pattern: form.pattern,
          assigned_to: album.family,
          album_id: album.id,
        }).lastInsertRowid);
        groups.forEach((g, i) => {
          const page = book ? book.pages[i] : { title: '', story: '' };
          const pageId = q.insertPage.run(journalId, i + 1, page.title, g.date, page.story).lastInsertRowid;
          g.photos.forEach((p, k) => q.addPagePhoto.run(pageId, p.id, k));
        });
        if (groups.length) q.setCover.run(groups[0].photos[0].id, journalId);
      })();
      const n = groups.length;
      req.flash('success', book
        ? `Your journal is written: ${n} page${n === 1 ? '' : 's'}. Read it through, change anything, then send it to the family.`
        : n ? `${n} page${n === 1 ? '' : 's'} laid out from the album. Add the words, then send it to the family.`
          : 'Your journal is ready. Add the first page.');
      res.redirect(`/studio/journals/${journalId}`);
    } catch (err) {
      if (err instanceof AiError) return renderMakeForm(req, res, form, err.message);
      next(err);
    }
  });

  // Find a draft and the family it is for (the editor's children and photos come from that family).
  const studioDraft = (req, id) => {
    const journal = q.studioDraft.get(id, req.user.id);
    if (journal) req.family = familyOf(journal.assigned_to);
    return journal;
  };
  const familyArgs = (req) => ({ me: req.user.id, ident: req.family.ident, pid: req.family.parent ? req.family.parent.id : null });

  router.post('/studio/journals/:id/send', photographer, (req, res, next) => {
    const journal = studioDraft(req, Number(req.params.id) || 0);
    if (!journal) return next();
    const family = req.family;
    if (!family.parent) {
      req.flash('error', `${family.name} doesn’t have an account yet. Create their account from the Families page, then send the journal.`);
      return res.redirect(`/studio/journals/${journal.id}`);
    }
    db.transaction(() => {
      // Once sent, the book is the family's: only their own photos and children can be in it.
      q.dropHiddenPhotos.run(journal.id, family.parent.id);
      q.dropHiddenCover.run(journal.id, family.parent.id);
      q.dropForeignChild.run(journal.id, family.parent.id);
      q.send.run(family.parent.id, journal.id);
    })();
    req.flash('success', `“${journal.title}” was sent to ${family.parent.name}. It’s in their Memory books now, and theirs to keep and edit.`);
    res.redirect('/studio/journals');
  });

  editor({
    prefix: '/studio/journals',
    guard: photographer,
    view: studioView,
    scope: {
      find: studioDraft,
      findForRead: (req, id) => studioDraft(req, id) || q.studioAny.get(id, req.user.id),
      canEdit: (journal) => !journal.sent_at,
      visible: (req, photo) => photo.uploaded_by === req.user.id,
      children: (req) => (req.family.parent ? q.children.all(req.family.parent.id) : []),
      childOk: (req, id) => Boolean(req.family.parent && q.child.get(id, req.family.parent.id)),
      library: (req) => q.familyPhotos.all(familyArgs(req)),
      photoOk: (req, id) => Boolean(q.familyPhoto.get({ ...familyArgs(req), id })),
    },
  });

  return router;
};
