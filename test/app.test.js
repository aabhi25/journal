'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { createApp } = require('../src/app');

const INVITE = 'test-invite';
let server;
let base;
let dataDir;
let jpeg;

/** Minimal browser: keeps cookies, reads the CSRF token from pages, follows nothing automatically. */
class Client {
  constructor() { this.cookies = new Map(); this.csrf = null; }

  async req(method, url, { form, multipart } = {}) {
    const headers = { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    let body;
    if (form) {
      body = new URLSearchParams({ _csrf: this.csrf || '', ...form });
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (multipart) {
      body = new FormData();
      body.append('_csrf', this.csrf || '');
      for (const [k, v] of Object.entries(multipart.fields || {})) body.append(k, v);
      for (const f of multipart.files || []) body.append('photos', new Blob([f.data], { type: f.type || 'image/jpeg' }), f.name);
    }
    const res = await fetch(base + url, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const type = res.headers.get('content-type') || '';
    const text = type.includes('text') || type.includes('json') ? await res.text() : '';
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text, type };
  }

  get(url) { return this.req('GET', url); }
  post(url, form) { return this.req('POST', url, { form }); }
  upload(url, fields, files) { return this.req('POST', url, { multipart: { fields, files } }); }

  async register(fields) {
    await this.get(`/register${fields.role === 'photographer' ? '?role=photographer' : ''}`);
    return this.post('/register', { password: 'password123', password_confirm: 'password123', ...fields });
  }
}

const photo = (name = 'photo.jpg') => ({ name, data: jpeg });

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-test-'));
  const { app } = createApp({ dataDir, sessionSecret: 'test-secret', photographerCode: INVITE });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  jpeg = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#e07a5f' } }).jpeg().toBuffer();
});

after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('landing page and auth pages render', async () => {
  const c = new Client();
  for (const url of ['/', '/login', '/register', '/register?role=photographer']) {
    assert.equal((await c.get(url)).status, 200, url);
  }
});

test('protected pages redirect to sign-in', async () => {
  const c = new Client();
  const res = await c.get('/photos');
  assert.equal(res.status, 302);
  assert.match(res.location, /^\/login\?next=%2Fphotos/);
});

test('photographer sign-up requires the invite code', async () => {
  const bad = await new Client().register({ role: 'photographer', name: 'P', email: 'p-bad@test.dev', invite_code: 'nope' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /invite code is not valid/);
  const ok = await new Client().register({ role: 'photographer', name: 'P', email: 'p-ok@test.dev', invite_code: INVITE });
  assert.equal(ok.status, 302);
  assert.equal(ok.location, '/studio');
});

test('forms without a valid CSRF token are rejected', async () => {
  const c = new Client();
  await c.get('/login');
  c.csrf = 'forged';
  const res = await c.post('/login', { email: 'x@test.dev', password: 'whatever1' });
  assert.equal(res.status, 403);
});

test('full flow: photographer delivers, parent claims on sign-up, privacy between families', async () => {
  const studio = new Client();
  await studio.register({ role: 'photographer', name: 'Sam', studio_name: 'Sunny', email: 'studio@test.dev', invite_code: INVITE });

  // Deliver to a family that has no account yet.
  await studio.get('/studio');
  const up = await studio.upload('/studio/upload', { email: 'Family@Test.dev', caption: 'Park session' }, [photo('a.jpg'), photo('b.jpg')]);
  assert.equal(up.status, 302);
  assert.equal(up.location, '/studio/clients/family%40test.dev');
  const lookup = JSON.parse((await studio.get('/studio/lookup?email=family@test.dev')).text);
  assert.equal(lookup.status, 'new');

  // Non-images are skipped with a message, not stored.
  const junk = await studio.upload('/studio/upload', { email: 'family@test.dev' }, [{ name: 'notes.txt', data: Buffer.from('hello'), type: 'text/plain' }]);
  assert.equal(junk.status, 302);

  // The parent signs up with that e-mail and finds the photos waiting.
  const parent = new Client();
  const reg = await parent.register({ name: 'Alex', email: 'family@test.dev' });
  assert.equal(reg.location, '/home');
  const home = await parent.get('/home');
  assert.match(home.text, /already shared 2 photos/);
  assert.match(home.text, /2 new photos/);

  const library = await parent.get('/photos?source=photographer');
  const ids = [...library.text.matchAll(/href="\/photos\/(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(ids.length, 2);
  assert.doesNotMatch((await parent.get('/home')).text, /new photos? from your photographer/, 'viewing clears the new badge');

  // Parent adds a child; photographer can now see and tag that child.
  await parent.get('/children/new');
  const child = await parent.post('/children', { name: 'Maya', birthdate: '2025-03-14' });
  const childId = Number(child.location.split('/').pop());
  const lookup2 = JSON.parse((await studio.get('/studio/lookup?email=family@test.dev')).text);
  assert.deepEqual(lookup2, { status: 'parent', name: 'Alex', children: [{ id: childId, name: 'Maya' }] });

  // Media access: owner family and uploading photographer only.
  assert.equal((await parent.get(`/media/${ids[0]}/thumb`)).status, 200);
  assert.equal((await studio.get(`/media/${ids[0]}/display`)).status, 200);
  const stranger = new Client();
  await stranger.register({ name: 'Other', email: 'other@test.dev' });
  assert.equal((await stranger.get(`/media/${ids[0]}/thumb`)).status, 404);
  assert.equal((await stranger.get(`/photos/${ids[0]}`)).status, 404);
  assert.equal((await new Client().get(`/media/${ids[0]}/thumb`)).status, 404);

  // Roles are enforced.
  assert.equal((await parent.get('/studio')).status, 403);
  assert.equal((await studio.get('/home')).status, 403);

  // A parent cannot delete a photographer's photo, but can delete their own.
  await parent.get(`/photos/${ids[0]}`);
  await parent.post(`/photos/${ids[0]}/delete`, {});
  assert.equal((await parent.get(`/photos/${ids[0]}`)).status, 200, 'studio photo still there');

  await parent.get('/photos/upload');
  const own = await parent.upload('/photos/upload', { child_id: String(childId), taken_on: '2025-06-01' }, [photo('mine.jpg')]);
  assert.equal(own.location, `/children/${childId}`);
  const childPage = await parent.get(`/children/${childId}`);
  const ownId = Number(childPage.text.match(/href="\/photos\/(\d+)"/)[1]);
  assert.match(childPage.text, /June 2025/);
  await parent.post(`/photos/${ownId}/delete`, {});
  assert.equal((await parent.get(`/photos/${ownId}`)).status, 404);
});

test('memory books: pages, photo ownership, ordering and reading', async () => {
  const parent = new Client();
  await parent.register({ name: 'Jo', email: 'jo@test.dev' });
  await parent.get('/photos/upload');
  await parent.upload('/photos/upload', {}, [photo('1.jpg'), photo('2.jpg')]);
  const lib = await parent.get('/photos');
  const [p1, p2] = [...lib.text.matchAll(/href="\/photos\/(\d+)"/g)].map((m) => m[1]);

  // Someone else's photo must never end up in this book.
  const other = new Client();
  await other.register({ name: 'Kim', email: 'kim@test.dev' });
  await other.get('/photos/upload');
  await other.upload('/photos/upload', {}, [photo('k.jpg')]);
  const foreign = (await other.get('/photos')).text.match(/href="\/photos\/(\d+)"/)[1];

  await parent.get('/journals/new');
  const created = await parent.post('/journals', { title: 'Summer', theme: 'sky' });
  const jid = created.location.split('/').pop();

  await parent.get(`/journals/${jid}/pages/new`);
  const body = new URLSearchParams({ _csrf: parent.csrf, title: 'Beach', body: 'Sandy toes', memory_date: '2026-07-01' });
  [p1, p2, foreign].forEach((id) => body.append('photo_ids', id));
  await fetch(`${base}/journals/${jid}/pages`, {
    method: 'POST', redirect: 'manual', body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: [...parent.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  await parent.post(`/journals/${jid}/pages`, { title: 'Second', body: 'Words only' });

  const reader = await parent.get(`/journals/${jid}/read`);
  assert.equal(reader.status, 200);
  assert.match(reader.text, /Beach/);
  assert.match(reader.text, /leaf-photos n2/, 'only the two own photos were attached');
  assert.doesNotMatch(reader.text, new RegExp(`/media/${foreign}/`));
  assert.ok(reader.text.indexOf('Beach') < reader.text.indexOf('Second'));

  const editor = await parent.get(`/journals/${jid}`);
  const secondId = editor.text.match(/id="page-(\d+)"[\s\S]*id="page-(\d+)"/)[2];
  await parent.post(`/journals/${jid}/pages/${secondId}/move`, { dir: 'up' });
  const reordered = (await parent.get(`/journals/${jid}/read`)).text;
  assert.ok(reordered.indexOf('Second') < reordered.indexOf('Beach'), 'page moved up');

  // Quick add from a photo creates a new page.
  await parent.get(`/photos/${p1}`);
  const quick = await parent.post('/journals/quick-add', { journal_id: jid, photo_id: p1 });
  assert.match(quick.location, new RegExp(`^/journals/${jid}/pages/\\d+/edit$`));

  // Other families cannot open the book.
  assert.equal((await other.get(`/journals/${jid}`)).status, 404);
  assert.equal((await other.get(`/journals/${jid}/read`)).status, 404);
});

test('photographer can move a photo to another family, which detaches it from the old one', async () => {
  const studio = new Client();
  await studio.register({ role: 'photographer', name: 'Lee', email: 'lee-studio@test.dev', invite_code: INVITE });
  const a = new Client();
  await a.register({ name: 'A', email: 'fam-a@test.dev' });
  await studio.get('/studio');
  await studio.upload('/studio/upload', { email: 'fam-a@test.dev' }, [photo()]);
  const clientPage = await studio.get('/studio/clients/fam-a%40test.dev');
  const pid = clientPage.text.match(/action="\/studio\/photos\/(\d+)"/)[1];

  await a.get('/journals/new');
  const jid = (await a.post('/journals', { title: 'Book' })).location.split('/').pop();
  await a.get(`/photos/${pid}`);
  await a.post('/journals/quick-add', { journal_id: jid, photo_id: pid });

  await studio.post(`/studio/photos/${pid}`, { caption: 'Oops', assigned_email: 'fam-b@test.dev' });
  assert.equal((await a.get(`/photos/${pid}`)).status, 404);
  assert.doesNotMatch((await a.get(`/journals/${jid}/read`)).text, new RegExp(`/media/${pid}/`));

  const b = new Client();
  const reg = await b.register({ name: 'B', email: 'fam-b@test.dev' });
  assert.equal(reg.status, 302);
  assert.equal((await b.get(`/photos/${pid}`)).status, 200);
});
