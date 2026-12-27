# Little Moments

A family photo journal. **Parents** sign in to see the photos their photographer delivered, add their own, organise everything by child, and build **memory books**: page-by-page journals of photos and stories that you can flip through or print.

The public site is for parents only. **Photographers** and the **superadmin** sign in on separate pages that aren't linked anywhere.

| Who          | Signs in at      | How the account is made |
|--------------|------------------|-------------------------|
| Parent       | `/login`         | They sign up, or a photographer creates the account from their mobile number |
| Photographer | `/studio/login`  | The superadmin creates it |
| Superadmin   | `/admin/login`   | `npm run create-admin` on the server (with a username such as `superadmin`) |

Everyone can sign in with a **mobile number or e-mail**. Superadmins can also have a **username**. Accounts created by someone else get a **temporary password**, and the person must choose their own the first time they sign in.

## Quick start

```bash
npm install
npm run seed     # optional: demo accounts and sample photos
npm start        # http://localhost:3000
```

Demo accounts (after `npm run seed`), all with password `demo1234`:

| Role         | Sign in at      | With                              |
|--------------|-----------------|-----------------------------------|
| Superadmin   | `/admin/login`  | `admin@demo.test`                 |
| Photographer | `/studio/login` | `studio@demo.test`                |
| Parent       | `/login`        | `98765 43210` or `parent@demo.test` |

The seed also leaves two photos waiting for mobile number `91234 56789`. Sign up as a parent with that number, or create the family from the studio, and the photos show up straight away.

### Put it online (Render)

Run it on the internet so you, photographers and parents can open it in any browser, with every push to GitHub going live automatically.

1. Sign in at [render.com](https://render.com) with your GitHub account.
2. Open **https://dashboard.render.com/blueprint/new** and pick the `journal` repository. Render reads `render.yaml` from it.
3. When asked for **ADMIN_PASSWORD**, type the superadmin password. It's stored in Render, not in the code.
4. Click **Apply** (Render shows the monthly price first; the persistent disk needs a paid plan).

After a few minutes Render gives you an address like `https://little-moments.onrender.com`. Sign in at `/admin/login` with username `superadmin`. From then on every push to `main` redeploys automatically, and open browser tabs refresh by themselves when the new version is up.

Notes:
- The database lives on the service's disk (`/var/data`) and survives deploys. Set up Cloudflare R2 in **Settings** so photos are stored there.
- The superadmin is created from `ADMIN_USERNAME` / `ADMIN_PASSWORD` only if it doesn't exist yet. Changing the password later in the app is kept; editing `ADMIN_PASSWORD` in Render does not reset it.
- To use your own domain, add it under the service's **Settings → Custom Domains** in Render.

### Live mode: updates appear on their own

On a Mac, double-click **`Start Little Moments.command`** in the project folder in Finder. Or run:

```bash
npm run live
```

This starts the app and opens it in your browser. Every 15 seconds it checks GitHub for new changes. When there are some, it downloads them, installs any new packages, restarts the app, and refreshes open browser tabs. Nothing to type after that: leave the window open, and press Ctrl+C in it to stop.

If you edit files in the project folder yourself, updates pause and the window says which files. Undo those edits (or run `git stash`) and updates resume. Your data folder is never touched.

The first time you double-click it, macOS may ask whether to open it: choose **Open**. If it says it can't be opened, right-click the file, choose **Open**, then confirm.

### Your superadmin account

```bash
npm run create-admin -- --username superadmin --set-password
```

This asks for the password twice (nothing is shown as you type or paste) and creates the account. Sign in at `/admin/login` with the username and that password. Running it again updates the password, which is how you get back in if you forget it.

The password is never written to a file or the code, only stored as a secure hash in the database. Alternatives:
- `--email you@example.com` and/or `--phone 98765 43210` instead of, or as well as, a username.
- Leave out `--set-password` to get a temporary password that you change at first sign-in.
- Set `ADMIN_PASSWORD` for scripted setups.

### Upgrading an existing install

```bash
git pull && npm install && npm start
```

The database upgrades itself on start, and existing users, photos and books are kept. Then run `npm run create-admin` (above). Photographer invite codes no longer exist; the superadmin creates photographer accounts.

Run the tests with `npm test`.

## What it does

### Superadmin (`/admin`)
- **Photographers**: create accounts (name, studio, mobile and/or e-mail), reset passwords, and turn accounts off or on.
- **Parents**: search all families, see who added them, reset passwords, and turn accounts off or on.
- **Settings**:
  - **Photo storage**: this server's disk, or **Cloudflare R2**.
  - **Parent sign-up**: on or off. When off, only photographers create parent accounts.
  - **Default country code**: added to 10-digit mobile numbers (91 by default), so `98765 43210` and `+91 98765-43210` are recognised as the same number.

### Photographers (`/studio`)
- **Add a family**: enter the parent's name, mobile number, optional e-mail and children's names. You get a temporary password and a ready-to-send message to copy into WhatsApp or SMS. Until the parent signs in for the first time, you can issue a new temporary password. After that, only the superadmin can reset it.
- **Deliver photos**: upload up to 30 photos at once to a family, chosen from your list or by typing a mobile number or e-mail. You can tag a child as you upload.
- If no account exists for that number yet, the photos wait. They appear as soon as the family signs up or you create their account.
- See which photos parents have viewed. You can edit captions, dates and child tags, move a photo to the right family, or delete it.

### Parents
- **Home**: children, new photos from the photographer (with a "new" badge until viewed), recent memory books.
- **Children**: a profile per child with their age and a month-by-month photo timeline. Any photo can be set as the profile picture.
- **Photos**: the whole family library, filterable by source (photographer / my uploads) and by child. Upload your own photos; the date is read from the photo's EXIF data when available. Each photo page lets you edit the caption, child and date, see how old the child was ("Maya was 6 months old"), download the original and add the photo to a memory book.
- **Memory books**: create a book (for one child or the whole family), choose a style (cream, blush, sky, sage) and a cover, then add pages. Each page has a title, a date, a story and up to 6 photos, which are laid out automatically. Pages can be reordered.
- **Book reader**: a full-screen, page-turning reader (arrow keys, swipe or buttons) that shows the child's age on each page. **Print / save as PDF** gives one page per sheet.

### Privacy and security
- Images are never public, on disk or in R2. Every image request goes through the app and is checked: only the family it belongs to and the photographer who uploaded it can see it. The R2 bucket stays private.
- Photographer and admin credentials don't work on the parent sign-in page, and every sign-in page gives the same error, so none of them reveal which accounts exist. Turned-off accounts are signed out immediately.
- Web-sized copies and thumbnails are auto-rotated and **stripped of EXIF metadata, including GPS location**. The untouched original is kept for download.
- Passwords are hashed with bcrypt, and temporary passwords must be replaced at first sign-in. Sessions use signed, HTTP-only, SameSite cookies. Every form has CSRF protection, sign-in and sign-up are rate-limited, and security headers (including a strict Content Security Policy) are set with Helmet.
- Parents can delete their own uploads. Photos delivered by a photographer can only be removed by that photographer.

## Cloudflare R2

1. In the Cloudflare dashboard, open **R2** and create a bucket (for example `little-moments-photos`). Leave public access **off**.
2. Under **R2 → Manage API tokens**, create a token with **Object Read & Write** permission for that bucket. Copy the **Access Key ID** and **Secret Access Key**.
3. Note your **Account ID** (shown on the R2 overview page).
4. In Little Moments, sign in as superadmin and go to **Settings → Photo storage**. Choose **Cloudflare R2**, fill in the four fields and save.

Saving runs a connection test first: it writes, reads and deletes a small file. If the test fails you'll see why, and nothing changes. From then on, new uploads go to R2. Photos uploaded earlier stay on the server's disk and keep working. The secret key is stored encrypted using `SESSION_SECRET`, so keep that value stable. If it changes, re-enter the secret key.

## Configuration

| Variable          | Default                        | Purpose |
|-------------------|--------------------------------|---------|
| `PORT`            | `3000`                         | HTTP port |
| `DATA_DIR`        | `./data`                       | Where the SQLite database and locally stored photos live |
| `SESSION_SECRET`  | generated, saved in `DATA_DIR` | Signs session cookies and encrypts stored secrets (R2 key) |
| `SECURE_COOKIES`  | `false`                        | Set to `true` when served over HTTPS |
| `TRUST_PROXY`     | unset                          | Set to `1` behind a reverse proxy or load balancer |

Back up the whole `DATA_DIR` folder: it contains the database (`app.db`), the session secret and any photos stored on disk.

## How it's built

- **Node.js 20+, Express 5**, server-rendered **EJS** pages. A small `public/js/app.js` adds upload previews, the photographer's e-mail lookup, the photo picker and the book reader. Every page still works without JavaScript.
- **SQLite** (better-sqlite3) for data. Photos go on the local disk or in **Cloudflare R2**, through the AWS S3 SDK, which R2 is compatible with.
- **sharp** builds a 2000px web copy and a 640px thumbnail for each upload; **exifr** reads the date taken.

```
server.js              entry point (config, secrets, listen)
src/app.js             Express app factory
src/db.js              schema
src/storage.js         image processing; local disk and Cloudflare R2 backends
src/settings.js        admin settings (secrets encrypted)
src/accounts.js        sign-in by e-mail or mobile, account creation, claiming waiting photos
src/routes/admin.js    superadmin panel
src/ingest.js          shared upload pipeline (parents and photographers)
src/middleware.js      auth, roles, CSRF, flash messages, uploads
src/routes/            auth, admin, studio (photographer), family (parent), journals, media
views/                 EJS templates
public/                CSS, JS, favicon
scripts/seed.js        demo data
scripts/create-admin.js  create a superadmin or change their password
test/app.test.js       integration tests
```

## Before running this for real families

- **Password reset by SMS or e-mail.** Today a photographer or the superadmin resets a password and passes it on. Self-service reset needs an SMS or e-mail provider.
- **Notifications** ("Your photos are ready!"), for the same reason.
- **Moving existing photos into R2.** Switching to R2 affects new uploads only. Photos already on disk stay there and keep working, but aren't copied across.
- **HEIC support** (iPhone's default format). The bundled image library can't decode HEIC, so those files are rejected with a clear message. Most phones export JPEG when sharing.
- Run it behind HTTPS with `SECURE_COOKIES=true`.
