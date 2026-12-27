'use strict';

const express = require('express');

module.exports = function mediaRoutes({ db, storage }) {
  const router = express.Router();
  const getPhoto = db.prepare('SELECT * FROM photos WHERE id = ?');

  // Every image goes through this access check — media files are never public,
  // whether they live on this server's disk or in a private R2 bucket.
  router.get('/media/:id/:variant', async (req, res, next) => {
    const { variant } = req.params;
    if (!req.user || !['thumb', 'display', 'original'].includes(variant)) return next();
    const photo = getPhoto.get(Number(req.params.id) || 0);
    const allowed = photo && (photo.parent_id === req.user.id || photo.uploaded_by === req.user.id);
    if (!allowed) return next();

    res.set('Cache-Control', 'private, max-age=86400');
    if (variant === 'original' && req.query.download) res.attachment(photo.original_name);
    try {
      if (!(await storage.send(photo, variant, res))) {
        res.removeHeader('Content-Disposition');
        next();
      }
    } catch (err) {
      if (res.headersSent) return res.destroy();
      console.error(`Could not load photo ${photo.id} (${variant}) from ${photo.storage}:`, err.message);
      res.status(502).set('Cache-Control', 'no-store').end();
    }
  });

  return router;
};
