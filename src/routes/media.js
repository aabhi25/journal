'use strict';

const fs = require('fs');
const express = require('express');

module.exports = function mediaRoutes({ db, storage }) {
  const router = express.Router();
  const getPhoto = db.prepare('SELECT * FROM photos WHERE id = ?');

  // Every image goes through this access check — media files are never public.
  router.get('/media/:id/:variant', (req, res, next) => {
    const { variant } = req.params;
    if (!req.user || !['thumb', 'display', 'original'].includes(variant)) return next();
    const photo = getPhoto.get(Number(req.params.id) || 0);
    const allowed = photo && (photo.parent_id === req.user.id || photo.uploaded_by === req.user.id);
    if (!allowed) return next();

    const file = storage.pathFor(photo, variant);
    if (!fs.existsSync(file)) return next();
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(storage.mimeFor(photo, variant));
    if (variant === 'original' && req.query.download) res.attachment(photo.original_name);
    res.sendFile(file);
  });

  return router;
};
