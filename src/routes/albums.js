'use strict';

const express = require('express');
const { ZipWriter } = require('../zip');

/**
 * The link a photographer shares: /a/<token>. The family must sign in, and only
 * sees the photos in it that belong to their own library.
 */
module.exports = function albumRoutes({ db, storage }) {
  const router = express.Router();
  const q = {
    album: db.prepare(`SELECT a.*, u.name AS photographer_name, u.studio_name
                       FROM albums a JOIN users u ON u.id = a.photographer_id WHERE a.token = ?`),
    photos: db.prepare('SELECT * FROM photos WHERE album_id = ? AND parent_id = ? ORDER BY taken_on IS NULL, taken_on, id'),
    opened: db.prepare(`UPDATE albums SET opened_at = COALESCE(opened_at, datetime('now')) WHERE id = ?`),
    seen: db.prepare('UPDATE photos SET seen = 1 WHERE album_id = ? AND parent_id = ?'),
  };

  // Signed-out visitors sign in first; the photographer is sent to their own view of the album.
  const loadAlbum = (req, res, next) => {
    if (!/^[\w-]{8,40}$/.test(req.params.token)) return next('route');
    if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(`/a/${req.params.token}`)}`);
    const album = q.album.get(req.params.token);
    if (!album) return next('route');
    if (req.user.role === 'photographer' && album.photographer_id === req.user.id) return res.redirect(`/studio/albums/${album.id}`);
    if (req.user.role !== 'parent') {
      return res.status(403).render('error', { title: 'Not available', message: 'This album is for the family it was shared with. Sign in with their account to open it.' });
    }
    const photos = q.photos.all(album.id, req.user.id);
    if (!photos.length) return next('route');
    req.album = album;
    req.albumPhotos = photos;
    next();
  };

  router.get('/a/:token', loadAlbum, (req, res) => {
    const { album, albumPhotos: photos } = req;
    q.opened.run(album.id);
    q.seen.run(album.id, req.user.id);
    res.render('parent/album', {
      title: album.title,
      album,
      studio: album.studio_name || album.photographer_name,
      photos,
    });
  });

  router.get('/a/:token/download', loadAlbum, async (req, res, next) => {
    const { album, albumPhotos: photos } = req;
    const base = (album.title || 'Little Moments photos').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'photos';
    res.set('Cache-Control', 'no-store');
    res.attachment(`${base}.zip`);
    res.type('application/zip');
    const zip = new ZipWriter(res);
    try {
      for (const p of photos) {
        const data = await storage.read(p, 'original');
        if (!data) continue;
        const when = p.taken_on ? new Date(`${p.taken_on}T12:00:00`) : new Date(String(p.created_at).replace(' ', 'T') + 'Z');
        await zip.add(p.original_name || `photo-${p.id}.${p.original_ext || 'jpg'}`, data, Number.isNaN(when.getTime()) ? new Date() : when);
      }
      await zip.finish();
      q.opened.run(album.id);
    } catch (err) {
      console.error(`Could not build the download for album ${album.id}:`, err.message);
      if (!res.headersSent) return next(err);
      res.destroy();
    }
  });

  return router;
};
