'use strict';

const express = require('express');
const { requireRole } = require('../middleware');
const { str, intOrNull, cleanDate, ageOn, formatDate, THEMES, PATTERNS } = require('../helpers');
const { AiError, MAX_PHOTOS, planPages } = require('../ai');

const MAX_PAGE_PHOTOS = 6;
const PICKER_LIMIT = 600;

module.exports = function journalRoutes({ db, storage, ai }) {
  const router = express.Router();
  const parent = requireRole('parent');

  const q = {
    list: db.prepare(`
      SELECT j.*, c.name AS child_name,
        (SELECT COUNT(*) FROM journal_pages jp WHERE jp.journal_id = j.id) AS page_count,
        COALESCE(j.cover_photo_id, (SELECT jpp.photo_id FROM journal_pages jp JOIN journal_page_photos jpp ON jpp.page_id = jp.id
                                    WHERE jp.journal_id = j.id ORDER BY jp.position, jpp.position LIMIT 1)) AS cover_id
      FROM journals j LEFT JOIN children c ON c.id = j.child_id
      WHERE j.parent_id = ? ORDER BY j.updated_at DESC`),
    journal: db.prepare(`SELECT j.*, c.name AS child_name, c.birthdate AS child_birthdate
                         FROM journals j LEFT JOIN children c ON c.id = j.child_id WHERE j.id = ? AND j.parent_id = ?`),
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
  };

  const loadJournal = (req, res, next) => {
    req.journal = q.journal.get(Number(req.params.id) || 0, req.user.id);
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
    return id && q.child.get(id, req.user.id) ? id : null;
  };
  const themeFor = (raw) => (Object.hasOwn(THEMES, raw) ? raw : 'classic');
  const patternFor = (raw) => (Object.hasOwn(PATTERNS, raw) ? raw : 'plain');

  const savePagePhotos = (pageId, userId, rawIds) => {
    const ids = [].concat(rawIds || []).map(intOrNull).filter(Boolean);
    const unique = [...new Set(ids)].filter((id) => q.ownPhoto.get(id, userId)).slice(0, MAX_PAGE_PHOTOS);
    q.clearPagePhotos.run(pageId);
    unique.forEach((id, i) => q.addPagePhoto.run(pageId, id, i));
  };

  const withPhotos = (pages) => pages.map((p) => ({ ...p, photos: q.pagePhotos.all(p.id) }));

  // ---------- Journals ----------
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

  router.post('/journals', parent, (req, res) => {
    const form = {
      title: str(req.body.title, 120),
      subtitle: str(req.body.subtitle, 200),
      child_id: childIdFor(req, req.body.child_id),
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
    renderAiForm(req, res, { child_id: childIdFor(req, req.query.child), theme: 'classic', pattern: 'plain', about: '', photo_ids: [] }, null);
  });

  router.post('/journals/ai', parent, async (req, res, next) => {
    if (!ai.enabled()) return res.redirect('/journals/new');
    const form = {
      child_id: childIdFor(req, req.body.child_id),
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

      const book = await ai.writeBook({ pages, about: form.about, childName: child ? child.name : '' });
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

  router.get('/journals/:id', parent, loadJournal, (req, res) => {
    const pages = withPhotos(q.pages.all(req.journal.id));
    const inBook = q.journalPhotoIds.all(req.journal.id).map((r) => r.id);
    const library = q.pickerPhotos.all(req.user.id);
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
      children: q.children.all(req.user.id),
      coverChoices,
    });
  });

  router.post('/journals/:id', parent, loadJournal, (req, res) => {
    const title = str(req.body.title, 120) || req.journal.title;
    const coverId = intOrNull(req.body.cover_photo_id);
    q.update.run(
      title,
      str(req.body.subtitle, 200),
      childIdFor(req, req.body.child_id),
      themeFor(req.body.theme),
      patternFor(req.body.pattern),
      coverId && q.ownPhoto.get(coverId, req.user.id) ? coverId : null,
      req.journal.id,
    );
    req.flash('success', 'Book details saved.');
    res.redirect(`/journals/${req.journal.id}`);
  });

  router.post('/journals/:id/delete', parent, loadJournal, (req, res) => {
    q.remove.run(req.journal.id);
    req.flash('success', `“${req.journal.title}” was deleted. Your photos are still in your library.`);
    res.redirect('/journals');
  });

  router.get('/journals/:id/read', parent, loadJournal, (req, res) => {
    res.render('journals/read', {
      title: req.journal.title,
      journal: req.journal,
      pages: withPhotos(q.pages.all(req.journal.id)),
    });
  });

  // ---------- Pages ----------
  const renderPageForm = (req, res, page, selected, error) => {
    res.status(error ? 400 : 200).render('journals/page-form', {
      title: page.id ? 'Edit page' : 'New page',
      journal: req.journal,
      page,
      selected,
      library: q.pickerPhotos.all(req.user.id),
      maxPhotos: MAX_PAGE_PHOTOS,
      error,
    });
  };

  router.get('/journals/:id/pages/new', parent, loadJournal, (req, res) => {
    renderPageForm(req, res, { title: '', memory_date: '', body: '' }, [], null);
  });

  router.post('/journals/:id/pages', parent, loadJournal, (req, res) => {
    const title = str(req.body.title, 120);
    const body = str(req.body.body, 5000);
    const photoIds = [].concat(req.body.photo_ids || []);
    if (!title && !body && !photoIds.length) {
      return renderPageForm(req, res, { title, memory_date: req.body.memory_date, body }, [], 'Add a title, a story or at least one photo.');
    }
    const create = db.transaction(() => {
      const { pos } = q.nextPosition.get(req.journal.id);
      const { lastInsertRowid } = q.insertPage.run(req.journal.id, pos, title, cleanDate(req.body.memory_date), body);
      savePagePhotos(lastInsertRowid, req.user.id, photoIds);
      q.touch.run(req.journal.id);
    });
    create();
    req.flash('success', 'Page added.');
    res.redirect(`/journals/${req.journal.id}#pages`);
  });

  router.get('/journals/:id/pages/:pageId/edit', parent, loadJournal, loadPage, (req, res) => {
    renderPageForm(req, res, req.page, q.pagePhotos.all(req.page.id).map((p) => p.id), null);
  });

  router.post('/journals/:id/pages/:pageId', parent, loadJournal, loadPage, (req, res) => {
    db.transaction(() => {
      q.updatePage.run(str(req.body.title, 120), cleanDate(req.body.memory_date), str(req.body.body, 5000), req.page.id);
      savePagePhotos(req.page.id, req.user.id, req.body.photo_ids);
      q.touch.run(req.journal.id);
    })();
    req.flash('success', 'Page saved.');
    res.redirect(`/journals/${req.journal.id}#page-${req.page.id}`);
  });

  router.post('/journals/:id/pages/:pageId/delete', parent, loadJournal, loadPage, (req, res) => {
    q.deletePage.run(req.page.id);
    q.touch.run(req.journal.id);
    req.flash('success', 'Page removed.');
    res.redirect(`/journals/${req.journal.id}#pages`);
  });

  router.post('/journals/:id/pages/:pageId/move', parent, loadJournal, loadPage, (req, res) => {
    const pages = q.pages.all(req.journal.id);
    const i = pages.findIndex((p) => p.id === req.page.id);
    const j = req.body.dir === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < pages.length) {
      [pages[i], pages[j]] = [pages[j], pages[i]];
      db.transaction(() => pages.forEach((p, idx) => q.setPosition.run(idx + 1, p.id)))();
      q.touch.run(req.journal.id);
    }
    res.redirect(`/journals/${req.journal.id}#page-${req.page.id}`);
  });

  return router;
};
