# Little Moments

A family photo journal. **Photographers** deliver session photos straight to a family's library. **Parents** see those photos, add their own, organise everything by child, and build **memory books**: page-by-page journals of photos and stories that you can flip through or print.

## Quick start

```bash
npm install
npm run seed     # optional: demo accounts and sample photos
npm start        # http://localhost:3000
```

Demo accounts (after `npm run seed`):

| Role         | E-mail             | Password   |
|--------------|--------------------|------------|
| Photographer | `studio@demo.test` | `demo1234` |
| Parent       | `parent@demo.test` | `demo1234` |

The seed also leaves two photos assigned to `newfamily@demo.test`, a family with no account yet. Register a parent account with that e-mail and the photos show up straight away.

Run the tests with `npm test`.

## What it does

### Photographers (`/studio`)
- Sign up with an **invite code** (so random visitors can't become photographers).
- Upload up to 30 photos at once and **assign them to a family by the parent's e-mail**. If the parent already has an account, you can also tag a child.
- If the family hasn't signed up yet, the photos wait and are **claimed automatically** when someone registers with that e-mail.
- See every family you've delivered to, which photos the parents have viewed, and edit captions, dates and child tags. You can also move a photo to a different family (fixing a wrong e-mail) or delete it.

### Parents
- **Home**: children, new photos from the photographer (with a "new" badge until viewed), recent memory books.
- **Children**: a profile per child with their age and a month-by-month photo timeline. Any photo can be set as the profile picture.
- **Photos**: the whole family library, filterable by source (photographer / my uploads) and by child. Upload your own photos; the date is read from the photo's EXIF data when available. Each photo page lets you edit the caption, child and date, see how old the child was ("Maya was 6 months old"), download the original and add the photo to a memory book.
- **Memory books**: create a book (for one child or the whole family), choose a style (cream, blush, sky, sage) and a cover, then add pages. Each page has a title, a date, a story and up to 6 photos, which are laid out automatically. Pages can be reordered.
- **Book reader**: a full-screen, page-turning reader (arrow keys, swipe or buttons) that shows the child's age on each page. **Print / save as PDF** gives one page per sheet.

### Privacy and security
- Images are never public. Every image request is checked: only the family it belongs to and the photographer who uploaded it can see it.
- Web-sized copies and thumbnails are auto-rotated and **stripped of EXIF metadata, including GPS location**. The untouched original is kept for download.
- Passwords are hashed with bcrypt. Sessions use signed, HTTP-only, SameSite cookies. Every form has CSRF protection, sign-in and sign-up are rate-limited, and security headers (including a strict Content Security Policy) are set with Helmet.
- Parents can delete their own uploads. Photos delivered by a photographer can only be removed by that photographer.

## Configuration

| Variable                   | Default                       | Purpose |
|----------------------------|-------------------------------|---------|
| `PORT`                     | `3000`                        | HTTP port |
| `DATA_DIR`                 | `./data`                      | Where the SQLite database and photos are stored |
| `PHOTOGRAPHER_INVITE_CODE` | generated, printed at startup | Code photographers need to sign up |
| `SESSION_SECRET`           | generated, saved in `DATA_DIR`| Signs session cookies |
| `SECURE_COOKIES`           | `false`                       | Set to `true` when served over HTTPS |
| `TRUST_PROXY`              | unset                         | Set to `1` behind a reverse proxy or load balancer |

Back up the whole `DATA_DIR` folder: it contains the database (`app.db`) and every photo (`media/`).

## How it's built

- **Node.js 20+, Express 5**, server-rendered **EJS** pages. A small `public/js/app.js` adds upload previews, the photographer's e-mail lookup, the photo picker and the book reader. Every page still works without JavaScript.
- **SQLite** (better-sqlite3) for data and the local disk for photos, so there are no external services to set up.
- **sharp** builds a 2000px web copy and a 640px thumbnail for each upload; **exifr** reads the date taken.

```
server.js              entry point (config, secrets, listen)
src/app.js             Express app factory
src/db.js              schema
src/storage.js         image processing and file storage
src/ingest.js          shared upload pipeline (parents and photographers)
src/middleware.js      auth, roles, CSRF, flash messages, uploads
src/routes/            auth, studio (photographer), family (parent), journals, media
views/                 EJS templates
public/                CSS, JS, favicon
scripts/seed.js        demo data
test/app.test.js       integration tests
```

## Before running this for real families

This is a complete, working first version. For a public launch you'd typically add:
- **Password reset and e-mail notifications** ("Your photos are ready!"). Both need an e-mail provider, which isn't included.
- **Cloud storage and a managed database** (for example S3 or R2 for photos and Postgres for data) if you run more than one server. Today, storage goes through `src/storage.js`, so swapping it out is contained to that file.
- **An admin area** to manage photographers. Today, access is controlled by the invite code.
- **HEIC support** (iPhone's default format). The bundled image library can't decode HEIC, so those files are rejected with a clear message. Most phones export JPEG when sharing.
- Run it behind HTTPS with `SECURE_COOKIES=true`.
