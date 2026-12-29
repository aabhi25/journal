'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const sharp = require('sharp');
const { createApp } = require('../src/app');

let server;
let base;
let dataDir;
let jpeg;
let ctx;
let fakeAi;

/** Minimal browser: keeps cookies, picks up the CSRF token from pages, never follows redirects. */
class Client {
  constructor() { this.cookies = new Map(); this.csrf = null; }

  cookieHeader() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }

  async req(method, url, { form, multipart, params } = {}) {
    const headers = { cookie: this.cookieHeader() };
    let body;
    if (form || params) {
      body = params || new URLSearchParams();
      body.set('_csrf', this.csrf || '');
      for (const [k, v] of Object.entries(form || {})) body.set(k, v);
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

  async login(pathname, identifier, password) {
    await this.get(pathname);
    return this.post(pathname, { identifier, password });
  }

  async registerParent(fields) {
    await this.get('/register');
    return this.post('/register', { password: 'password123', password_confirm: 'password123', ...fields });
  }

  /** Complete the forced first-login password change. */
  async choosePassword(password = 'my-own-pass1') {
    await this.get('/account/password');
    return this.post('/account/password', { password, password_confirm: password });
  }
}

const photo = (name = 'photo.jpg') => ({ name, data: jpeg });
const idsIn = (html) => [...html.matchAll(/href="\/photos\/(\d+)"/g)].map((m) => Number(m[1]));
const credsFrom = (html) => html.match(/class="creds-pass">([^<]+)</)[1];

let counter = 0;
const uniquePhone = () => `9${String(800000000 + (counter += 1)).padStart(9, '0')}`;

/** Make a staff account directly, then sign in through its hidden page. */
async function staff(role, extra = {}) {
  const email = `${role}${(counter += 1)}@test.dev`;
  ctx.accounts.create({ name: role === 'admin' ? 'Boss' : 'Sam', email, password: 'staff-pass1', role, ...extra });
  const c = new Client();
  const res = await c.login('/login', email, 'staff-pass1');
  assert.equal(res.status, 302, `${role} sign-in`);
  return c;
}

/**
 * A stand-in for the Claude and OpenAI APIs. Accepts the key GOOD-KEY, records
 * every request, and writes a book with one entry per "Page N" in the prompt.
 */
function startFakeAi() {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const isClaude = req.url.startsWith('/claude/');
      const key = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
      requests.push({ provider: isClaude ? 'claude' : 'openai', url: req.url, body });
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (key !== 'GOOD-KEY') {
        return isClaude
          ? send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
          : send(401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } });
      }
      const parts = isClaude ? body.messages[0].content : body.messages[1].content;
      const texts = (Array.isArray(parts) ? parts : [{ type: 'text', text: parts }]).filter((p) => p.type === 'text').map((p) => p.text);
      if (texts.some((t) => t.includes('PLEASE-FAIL'))) {
        return send(400, isClaude ? { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } } : { error: { message: 'bad request', type: 'invalid_request_error' } });
      }
      const pageCount = texts.filter((t) => /^Page \d+/.test(t)).length;
      const reply = pageCount
        ? JSON.stringify({
          title: 'A Little Year',
          subtitle: 'Written with love',
          pages: Array.from({ length: pageCount }, (_, i) => ({ page: i + 1, title: `Moment ${i + 1}`, story: `Story number ${i + 1}.` })),
        })
        : 'ready';
      if (isClaude) {
        return send(200, {
          id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        });
      }
      return send(200, {
        id: 'chatcmpl_1', object: 'chat.completion', created: 0, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: reply, refusal: null }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    });
  });
  return { srv, requests };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-test-'));
  fakeAi = startFakeAi();
  await new Promise((r) => fakeAi.srv.listen(0, '127.0.0.1', r));
  const aiBase = `http://127.0.0.1:${fakeAi.srv.address().port}`;
  ctx = createApp({
    dataDir, sessionSecret: 'test-secret', loginAttempts: 10000,
    aiBaseUrls: { claude: `${aiBase}/claude`, openai: `${aiBase}/openai/v1` },
  });
  assert.equal(ctx.settings.get('parent_signup'), '0', 'new sites start invite-only');
  ctx.settings.setMany({ parent_signup: '1' }); // most tests sign parents up themselves
  server = ctx.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  jpeg = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#e07a5f' } }).jpeg().toBuffer();
});

after(() => {
  server.close();
  fakeAi.srv.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('public site is for parents only', async () => {
  const c = new Client();
  const landing = await c.get('/');
  assert.equal(landing.status, 200);
  assert.doesNotMatch(landing.text, /studio\/login|admin\/login|role=photographer|I'm a photographer/);
  const register = await c.get('/register');
  assert.doesNotMatch(register.text, /photographer sign-up|invite code/i);
  assert.equal((await c.get('/login')).status, 200);
  for (const url of ['/studio/login', '/admin/login']) assert.equal((await c.get(url)).location, '/login', `${url} moved to /login`);
});

test('protected areas all redirect to the one sign-in page', async () => {
  const c = new Client();
  assert.match((await c.get('/photos')).location, /^\/login\?next=/);
  assert.match((await c.get('/studio')).location, /^\/login\?next=%2Fstudio/);
  assert.match((await c.get('/admin/settings')).location, /^\/login\?next=%2Fadmin%2Fsettings/);
});

test('one sign-in page sends every kind of account to its own home', async () => {
  ctx.accounts.create({ name: 'P', email: 'cam@test.dev', password: 'staff-pass1', role: 'photographer' });
  ctx.accounts.create({ name: 'B', email: 'boss@test.dev', password: 'staff-pass1', role: 'admin' });
  const mobile = uniquePhone();
  ctx.accounts.create({ name: 'F', phone: `+91${mobile}`, password: 'staff-pass1', role: 'parent' });

  assert.equal((await new Client().login('/login', 'cam@test.dev', 'staff-pass1')).location, '/studio');
  assert.equal((await new Client().login('/login', 'boss@test.dev', 'staff-pass1')).location, '/admin');
  assert.equal((await new Client().login('/login', mobile, 'staff-pass1')).location, '/home');

  const wrong = await new Client().login('/login', 'cam@test.dev', 'wrong-pass1');
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /don’t match an account/);

  // ?next= only applies when it suits the account: a photographer is never sent to admin pages.
  const c = new Client();
  await c.get('/login?next=%2Fadmin%2Fsettings');
  const res = await c.post('/login', { identifier: 'cam@test.dev', password: 'staff-pass1', next: '/admin/settings' });
  assert.equal(res.location, '/studio');
  const b = new Client();
  await b.get('/login?next=%2Fadmin%2Fsettings');
  assert.equal((await b.post('/login', { identifier: 'boss@test.dev', password: 'staff-pass1', next: '/admin/settings' })).location, '/admin/settings');
});

test('forms without a valid CSRF token are rejected', async () => {
  const c = new Client();
  await c.get('/login');
  c.csrf = 'forged';
  assert.equal((await c.post('/login', { identifier: 'x@test.dev', password: 'whatever1' })).status, 403);
});

test('superadmin creates a photographer, who must choose a password on first sign-in', async () => {
  const admin = await staff('admin');
  await admin.get('/admin');
  const created = await admin.post('/admin/photographers', { name: 'Riya', studio_name: 'Riya Clicks', phone: '98111 22233' });
  assert.equal(created.status, 200);
  const temp = credsFrom(created.text);
  assert.match(created.text, /\+919811122233/);

  const p = new Client();
  const first = await p.login('/login', '9811122233', temp);
  assert.equal(first.location, '/account/password');
  assert.equal((await p.get('/studio')).location, '/account/password', 'blocked until password chosen');
  const same = await (async () => { await p.get('/account/password'); return p.post('/account/password', { password: temp, password_confirm: temp }); })();
  assert.equal(same.status, 400, 'must differ from the temporary password');
  assert.equal((await p.choosePassword()).location, '/studio');
  assert.equal((await p.get('/studio')).status, 200);

  // Non-admins can't reach admin pages; admins can turn accounts off.
  assert.equal((await p.get('/admin')).status, 403);
  const row = ctx.accounts.find({ phone: '+919811122233' });
  await admin.get('/admin');
  await admin.post(`/admin/users/${row.id}/toggle`, {});
  assert.match((await p.get('/studio')).location, /^\/login\?next=/, 'session ends when turned off');
  assert.equal((await new Client().login('/login', '9811122233', 'my-own-pass1')).status, 401);
});

test('photographer creates a family by mobile number; parent signs in with a temporary password', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio/families/new');
  const created = await studio.post('/studio/families', { name: 'Neha', phone: mobile, children: 'Aarav, Diya' });
  assert.equal(created.status, 200);
  const temp = credsFrom(created.text);

  const lookup = JSON.parse((await studio.get(`/studio/lookup?q=${mobile}`)).text);
  assert.equal(lookup.status, 'parent');
  assert.deepEqual(lookup.children.map((c) => c.name).sort(), ['Aarav', 'Diya']);

  await studio.get('/studio');
  const up = await studio.upload('/studio/upload', { client: `+91 ${mobile}`, child_id: String(lookup.children[0].id) }, [photo('a.jpg'), photo('b.jpg')]);
  assert.match(up.location, /^\/studio\/albums\/\d+$/, 'each upload becomes an album to share');

  // Photographer can issue a fresh temporary password while the parent hasn't signed in.
  const parentRow = ctx.accounts.find({ phone: `+91${mobile}` });
  await studio.get(up.location);
  const reset = await studio.post(`/studio/families/${parentRow.id}/reset-password`, {});
  const temp2 = credsFrom(reset.text);
  assert.notEqual(temp2, temp);

  const parent = new Client();
  assert.equal((await parent.login('/login', mobile, temp)).status, 401, 'old temporary password no longer works');
  assert.equal((await parent.login('/login', `0${mobile}`, temp2)).location, '/account/password');
  assert.equal((await parent.choosePassword()).location, '/home');
  const home = await parent.get('/home');
  assert.match(home.text, /2 new photos/);
  assert.match(home.text, /Aarav/);

  // After the parent has chosen a password, the photographer can no longer reset it.
  await studio.get(up.location);
  const blocked = await studio.post(`/studio/families/${parentRow.id}/reset-password`, {});
  assert.equal(blocked.status, 302);
  assert.equal((await parent.login('/login', mobile, 'my-own-pass1')).status, 302);
});

test('albums: each upload gets a private link the family signs in to open and download', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio');
  const created = await studio.post('/studio/families', { name: 'Ira', phone: mobile });
  const temp = credsFrom(created.text);

  await studio.get('/studio/upload');
  const up = await studio.upload('/studio/upload', { client: `+91${mobile}`, caption: 'Beach day' }, [photo('one.jpg'), photo('two.jpg')]);
  const albumPage = await studio.get(up.location);
  assert.equal(albumPage.status, 200);
  assert.match(albumPage.text, /Beach day/);
  assert.match(albumPage.text, /wa\.me\/91/, 'WhatsApp button for a mobile number');
  const link = albumPage.text.match(/id="album-link" value="[^"]*(\/a\/[\w-]+)"/)[1];
  assert.match((await studio.get('/studio/albums')).text, /Beach day[\s\S]*Not opened yet/);
  assert.equal((await studio.get(link)).location, up.location, 'the photographer is sent to their own view');

  // Signed out: sign in first, then straight back to the album.
  const family = new Client();
  assert.equal((await family.get(link)).location, `/login?next=${encodeURIComponent(link)}`);
  await family.get(`/login?next=${encodeURIComponent(link)}`);
  await family.post('/login', { identifier: mobile, password: temp, next: link });
  await family.choosePassword();
  const res = await family.post('/login', { identifier: mobile, password: 'my-own-pass1', next: link });
  assert.equal(res.location, link);
  const view = await family.get(link);
  assert.equal(view.status, 200);
  assert.match(view.text, /Beach day/);
  assert.match(view.text, /Download all/);
  assert.equal((view.text.match(/class="family-photo"/g) || []).length, 2);
  assert.match((await studio.get('/studio/albums')).text, /Beach day[\s\S]*Opened/);

  // Download all: a zip with both photos.
  const zip = await fetch(`${base}${link}/download`, { headers: { cookie: family.cookieHeader() } });
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type'), /zip/);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'starts like a zip file');
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(bytes.readUInt16LE(end + 10), 2, 'two photos inside');

  // Another family can't open it, even signed in.
  const stranger = new Client();
  await stranger.registerParent({ name: 'Other', phone: uniquePhone() });
  assert.equal((await stranger.get(link)).status, 404);
  assert.equal((await new Client().get('/a/not-a-real-token-123')).location, '/login?next=%2Fa%2Fnot-a-real-token-123');
});

test('background upload: album first, then any number of photos one at a time, retries saved once', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio');
  await studio.post('/studio/families', { name: 'Tara', phone: mobile, children: 'Kabir' });
  const kid = JSON.parse((await studio.get(`/studio/lookup?q=${mobile}`)).text).children[0];

  const page = await studio.get('/studio/upload');
  assert.match(page.text, /Select as many as you like/);
  assert.doesNotMatch(page.text, /up to 30 at a time/);

  const bad = await studio.post('/studio/albums', { client: '' });
  assert.equal(bad.status, 400);
  const start = await studio.post('/studio/albums', { client: `+91${mobile}`, child_id: String(kid.id), caption: 'Birthday party' });
  assert.equal(start.status, 200);
  const album = JSON.parse(start.text);
  assert.equal(album.family, 'Tara');
  assert.doesNotMatch((await studio.get('/studio/albums')).text, /Birthday party/, 'an album shows up once it has photos');

  const sendOne = async (key, file, csrf = studio.csrf) => {
    const body = new FormData();
    body.append('key', key);
    body.append('photo', new Blob([file.data], { type: 'image/jpeg' }), file.name);
    const res = await fetch(base + album.photosUrl, { method: 'POST', body, headers: { cookie: studio.cookieHeader(), 'x-csrf-token': csrf || '', accept: 'application/json' } });
    return { status: res.status, data: res.headers.get('content-type').includes('json') ? await res.json() : null };
  };
  const files = Array.from({ length: 35 }, (_, i) => photo(`p${i}.jpg`));
  const results = [];
  for (let i = 0; i < files.length; i += 5) results.push(...await Promise.all(files.slice(i, i + 5).map((f, j) => sendOne(`${i + j}:${f.name}`, f))));
  assert.ok(results.every((r) => r.status === 200 && r.data.id), 'more than 30 photos go into one album');
  const retry = await sendOne('0:p0.jpg', files[0]);
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.id, results[0].data.id, 'a retried photo is saved only once');
  const notPhoto = await sendOne('x:notes.jpg', { name: 'notes.jpg', data: Buffer.from('not really a photo') });
  assert.equal(notPhoto.status, 422);
  assert.match(notPhoto.data.error, /not an image/);
  assert.equal((await sendOne('y:a.jpg', files[1], 'wrong-token')).status, 403);

  const row = ctx.db.prepare('SELECT COUNT(*) n, MIN(child_id) child, MIN(caption) caption FROM photos WHERE album_id = ?').get(album.id);
  assert.deepEqual(row, { n: 35, child: kid.id, caption: '' }, 'the album name stays on the album, not on each photo');

  const done = JSON.parse((await studio.post(album.doneUrl, { failed: '1' })).text);
  assert.equal(done.next, `/studio/albums/${album.id}`);
  const shown = await studio.get(done.next);
  assert.match(shown.text, /35 photos uploaded\. 1 couldn’t be uploaded\. Your album is ready to share\./);
  assert.match((await studio.get('/studio/albums')).text, /Birthday party/);

  // Another photographer can't add to this album.
  const other = await staff('photographer');
  await other.get('/studio');
  const body = new FormData();
  body.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'x.jpg');
  const foreign = await fetch(base + album.photosUrl, { method: 'POST', body, headers: { cookie: other.cookieHeader(), 'x-csrf-token': other.csrf } });
  assert.equal(foreign.status, 404);

  // An upload that never sent a photo leaves no album behind.
  const empty = JSON.parse((await studio.post('/studio/albums', { client: `+91${mobile}` })).text);
  const gone = JSON.parse((await studio.post(empty.doneUrl, {})).text);
  assert.match(gone.next, /^\/studio\/upload/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM albums WHERE id = ?').get(empty.id).n, 0);
});

test('album page: edit in place, tag several photos at once, add a child, delete several', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio');
  await studio.post('/studio/families', { name: 'Isha', phone: mobile, children: 'Ria' });
  await studio.get('/studio/upload');
  const up = await studio.upload('/studio/upload', { client: mobile, caption: 'Newborn shoot' }, [photo('1.jpg'), photo('2.jpg'), photo('3.jpg'), photo('4.jpg')]);
  const albumUrl = up.location;
  const page = await studio.get(albumUrl);
  assert.match(page.text, /Select photos/);
  assert.match(page.text, /id="edit-photo"/, 'the Edit photo pop-up is on the album page');
  assert.doesNotMatch(page.text, />Edit photos</);
  const ids = [...page.text.matchAll(/name="ids" value="(\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 4);
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) n FROM photos WHERE id IN (${ids.join(',')}) AND caption = ''`).get().n, 4, 'album name is not copied into captions');
  const ria = ctx.db.prepare("SELECT id FROM children WHERE name = 'Ria' ORDER BY id DESC").get().id;

  const bulk = (fields, list) => {
    const params = new URLSearchParams();
    list.forEach((id) => params.append('ids', id));
    params.set('back', albumUrl);
    return studio.req('POST', '/studio/photos/bulk', { params, form: fields });
  };
  const tagged = await bulk({ action: 'tag', child_id: String(ria) }, ids.slice(0, 3));
  assert.equal(tagged.location, albumUrl);
  assert.match((await studio.get(albumUrl)).text, /3 photos tagged as Ria\./);
  const childOf = (id) => ctx.db.prepare('SELECT child_id FROM photos WHERE id = ?').get(id).child_id;
  assert.deepEqual(ids.map(childOf), [ria, ria, ria, null]);

  await bulk({ action: 'tag', child_id: '__new', new_child: 'Veer' }, [ids[3]]);
  const veer = ctx.db.prepare("SELECT id FROM children WHERE name = 'Veer'").get();
  assert.ok(veer, 'a new child can be added while tagging');
  assert.equal(childOf(ids[3]), veer.id);

  // Editing one photo from the album returns to the album.
  const edited = await studio.post(`/studio/photos/${ids[0]}`, { caption: 'Tiny toes', child_id: String(ria), deliver_to: mobile, back: albumUrl });
  assert.equal(edited.location, `${albumUrl}#photo-${ids[0]}`);

  // Another photographer's selection does nothing.
  const other = await staff('photographer');
  await other.get('/studio');
  const params = new URLSearchParams();
  params.append('ids', ids[1]);
  await other.req('POST', '/studio/photos/bulk', { params, form: { action: 'delete' } });
  assert.ok(ctx.db.prepare('SELECT id FROM photos WHERE id = ?').get(ids[1]));

  const del = await bulk({ action: 'delete' }, ids.slice(1, 3));
  assert.equal(del.location, albumUrl);
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) n FROM photos WHERE id IN (${ids.join(',')})`).get().n, 2);
  const last = await bulk({ action: 'delete' }, [ids[0], ids[3]]);
  assert.equal(last.location, '/studio/albums', 'an emptied album goes back to the album list');
});

test('albums: add more photos to an existing album, and rename it', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio');
  await studio.post('/studio/families', { name: 'Mira', phone: mobile, children: 'Avi' });
  await studio.get('/studio/upload');
  const up = await studio.upload('/studio/upload', { client: mobile, caption: 'Day one' }, [photo('a.jpg')]);
  const albumId = Number(up.location.split('/').pop());
  const page = await studio.get(up.location);
  assert.match(page.text, /href="\/studio\/upload\?album=\d+"/);
  assert.match(page.text, /id="rename-album"/);

  // The upload page offers to add to this album, not to start a new one.
  const addPage = await studio.get(`/studio/upload?album=${albumId}`);
  assert.match(addPage.text, /Add photos to “Day one”/);
  assert.match(addPage.text, /data-album-more="\/studio\/albums\/\d+\/more"/);
  assert.doesNotMatch(addPage.text, /name="caption"/);

  // Background uploader: continue the album, send a photo, finish.
  const avi = ctx.db.prepare("SELECT id FROM children WHERE name = 'Avi' ORDER BY id DESC").get().id;
  const more = JSON.parse((await studio.post(`/studio/albums/${albumId}/more`, { child_id: String(avi) })).text);
  assert.equal(more.id, albumId);
  assert.equal(more.title, 'Day one');
  const body = new FormData();
  body.append('key', 'b2:0:b.jpg');
  body.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'b.jpg');
  const sent = await fetch(base + more.photosUrl, { method: 'POST', body, headers: { cookie: studio.cookieHeader(), 'x-csrf-token': studio.csrf } });
  assert.equal(sent.status, 200);
  const done = JSON.parse((await studio.post(more.doneUrl, { mode: 'more', added: '1' })).text);
  assert.equal(done.next, `/studio/albums/${albumId}`);
  assert.match((await studio.get(done.next)).text, /1 photo added to the album\./);

  // Without scripts, the album id in the form does the same.
  await studio.get(`/studio/upload?album=${albumId}`);
  const plain = await studio.upload('/studio/upload', { album: String(albumId) }, [photo('c.jpg')]);
  assert.equal(plain.location, `/studio/albums/${albumId}`);
  const rows = ctx.db.prepare('SELECT child_id FROM photos WHERE album_id = ? ORDER BY id').all(albumId);
  assert.equal(rows.length, 3, 'all photos are in the one album');
  assert.equal(rows[1].child_id, avi, 'the new photos get the child chosen for them');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM albums WHERE photographer_id = (SELECT photographer_id FROM albums WHERE id = ?)').get(albumId).n, 1, 'no new album was made');

  // Rename.
  await studio.get(`/studio/albums/${albumId}`);
  assert.equal((await studio.post(`/studio/albums/${albumId}/rename`, { title: '  ' })).location, `/studio/albums/${albumId}?rename=1`);
  await studio.post(`/studio/albums/${albumId}/rename`, { title: 'Newborn shoot' });
  assert.equal(ctx.db.prepare('SELECT title FROM albums WHERE id = ?').get(albumId).title, 'Newborn shoot');
  const other = await staff('photographer');
  await other.get('/studio');
  assert.equal((await other.post(`/studio/albums/${albumId}/rename`, { title: 'Hijack' })).status, 404);
  assert.equal((await other.post(`/studio/albums/${albumId}/more`, {})).status, 404);
});

test('journals: a photographer makes one from an album, edits it, and sends it to the family', async () => {
  const family = new Client();
  const mobile = uniquePhone();
  await family.registerParent({ name: 'Surbhi', phone: mobile });
  await family.get('/children/new');
  const childId = Number((await family.post('/children', { name: 'Tvesha', birthdate: '2026-12-01' })).location.split('/').pop());

  const studio = await staff('photographer');
  await studio.get('/studio/upload');
  const up = await studio.upload('/studio/upload', { client: mobile, caption: 'Newborn shoot', child_id: String(childId) },
    [photo('a.jpg'), photo('b.jpg'), photo('c.jpg')]);
  const albumId = Number(up.location.split('/').pop());
  assert.match((await studio.get(up.location)).text, new RegExp(`href="/studio/journals/new\\?album=${albumId}"`));
  assert.match((await studio.get('/studio')).text, /href="\/studio\/journals"/, 'Journals is in the sidebar');

  // Make it: the album's photos are laid out as pages, the child comes from the tags.
  const form = await studio.get(`/studio/journals/new?album=${albumId}`);
  assert.match(form.text, new RegExp(`<option value="${albumId}" selected>Newborn shoot`));
  const made = await studio.post('/studio/journals', { album_id: String(albumId), start: 'layout', title: '', theme: 'classic', pattern: 'plain' });
  const jid = Number(made.location.split('/').pop());
  const draft = ctx.db.prepare('SELECT * FROM journals WHERE id = ?').get(jid);
  assert.equal(draft.title, 'Newborn shoot');
  assert.equal(draft.child_id, childId);
  assert.equal(draft.sent_at, null);
  assert.ok(ctx.db.prepare('SELECT COUNT(*) n FROM journal_pages WHERE journal_id = ?').get(jid).n >= 1);
  const editorPage = await studio.get(made.location);
  assert.match(editorPage.text, /Draft for <strong>Surbhi<\/strong>/);
  assert.match(editorPage.text, /Send to family/);
  assert.match(editorPage.text, /action="\/studio\/journals\/\d+\/pages\/\d+\/move"/, 'the editor links stay in the studio');

  // Pages can use the family's photos, never someone else's.
  const foreign = new Client();
  await foreign.registerParent({ name: 'Nope', phone: uniquePhone() });
  await foreign.get('/photos/upload');
  await foreign.upload('/photos/upload', {}, [photo('x.jpg')]);
  const foreignPhoto = ctx.db.prepare('SELECT MAX(id) id FROM photos WHERE parent_id = (SELECT id FROM users WHERE name = ?)').get('Nope').id;
  const familyPhoto = ctx.db.prepare('SELECT id FROM photos WHERE album_id = ? ORDER BY id DESC').get(albumId).id;
  await studio.get(`/studio/journals/${jid}/pages/new`);
  await studio.post(`/studio/journals/${jid}/pages`, { title: 'Home', body: 'First day home.', photo_ids: [String(familyPhoto), String(foreignPhoto)] });
  const last = ctx.db.prepare('SELECT id FROM journal_pages WHERE journal_id = ? ORDER BY position DESC').get(jid).id;
  assert.deepEqual(ctx.db.prepare('SELECT photo_id FROM journal_page_photos WHERE page_id = ?').all(last).map((r) => r.photo_id), [familyPhoto]);

  // Until it is sent, only the photographer sees it.
  assert.doesNotMatch((await family.get('/journals')).text, /Newborn shoot/);
  assert.equal((await family.get(`/journals/${jid}`)).status, 404);
  const rival = await staff('photographer');
  await rival.get('/studio');
  assert.equal((await rival.get(`/studio/journals/${jid}`)).status, 404);
  assert.equal((await rival.post(`/studio/journals/${jid}/send`, {})).status, 404);

  // Send: it becomes the family's, a gift they can edit; the photographer can only read it.
  await studio.get(`/studio/journals/${jid}`);
  assert.equal((await studio.post(`/studio/journals/${jid}/send`, {})).location, '/studio/journals');
  const sent = ctx.db.prepare('SELECT parent_id, sent_at FROM journals WHERE id = ?').get(jid);
  assert.equal(sent.parent_id, ctx.db.prepare('SELECT id FROM users WHERE phone = ?').get(`+91${mobile}`).id);
  assert.ok(sent.sent_at);
  assert.match((await family.get('/journals')).text, /Newborn shoot[\s\S]*A gift from/);
  assert.match((await family.get(`/journals/${jid}`)).text, /A gift from <strong>/);
  assert.equal((await family.get(`/journals/${jid}/read`)).status, 200);
  await family.get(`/journals/${jid}`);
  await family.post(`/journals/${jid}`, { title: 'Tvesha’s first days', theme: 'classic', pattern: 'plain' });
  assert.equal(ctx.db.prepare('SELECT title FROM journals WHERE id = ?').get(jid).title, 'Tvesha’s first days');

  assert.equal((await studio.get(`/studio/journals/${jid}`)).status, 404, 'no more editing after sending');
  const readOnly = await studio.get(`/studio/journals/${jid}/read`);
  assert.equal(readOnly.status, 200);
  assert.doesNotMatch(readOnly.text, /Edit book/);
  assert.match((await studio.get('/studio/journals')).text, /Sent to families[\s\S]*Tvesha’s first days/);

  // A family without an account can't be sent one yet.
  const nobody = uniquePhone();
  await studio.get('/studio/upload');
  const up2 = await studio.upload('/studio/upload', { client: nobody, caption: 'Pending' }, [photo('d.jpg')]);
  const j2 = (await studio.post('/studio/journals', { album_id: up2.location.split('/').pop(), start: 'empty' })).location;
  assert.match((await studio.get(j2)).text, /doesn’t have an account yet/);
  assert.equal((await studio.post(`${j2}/send`, {})).location, j2);
  assert.equal(ctx.db.prepare('SELECT sent_at FROM journals WHERE id = ?').get(Number(j2.split('/').pop())).sent_at, null);
});

test('parents sign up with a mobile number and receive photos waiting for it; sign-up can be turned off', async () => {
  const studio = await staff('photographer');
  const mobile = uniquePhone();
  await studio.get('/studio');
  await studio.upload('/studio/upload', { client: mobile, caption: 'Park' }, [photo()]);
  assert.equal(JSON.parse((await studio.get(`/studio/lookup?q=${mobile}`)).text).status, 'new');

  const parent = new Client();
  const reg = await parent.registerParent({ name: 'Kavya', phone: `+91-${mobile}` });
  assert.equal(reg.location, '/home');
  assert.match((await parent.get('/home')).text, /already shared 1 photo/);

  const dupe = await new Client().registerParent({ name: 'Again', phone: mobile });
  assert.equal(dupe.status, 400);

  const admin = await staff('admin');
  await admin.get('/admin/settings');
  await admin.post('/admin/settings/general', { country_code: '91' }); // checkbox unticked -> sign-up off
  const closed = new Client();
  assert.match((await closed.get('/register')).text, /invite‑only, for now/);
  assert.match((await closed.get('/')).text, /Request an invite/);
  await closed.get('/login');
  await closed.post('/register', { name: 'X', phone: uniquePhone(), password: 'password123', password_confirm: 'password123' });
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM users WHERE name = 'X'").get().n, 0);
  await admin.post('/admin/settings/general', { parent_signup: '1', country_code: '91' });
});

test('photos are private to their family and the photographer who uploaded them', async () => {
  const studio = await staff('photographer');
  const parent = new Client();
  const alexPhone = uniquePhone();
  await parent.registerParent({ name: 'Alex', phone: alexPhone });
  await studio.get('/studio');
  await studio.upload('/studio/upload', { client: alexPhone }, [photo()]);
  const [id] = idsIn((await parent.get('/photos')).text);
  assert.ok(id);

  assert.equal((await parent.get(`/media/${id}/thumb`)).status, 200);
  assert.equal((await studio.get(`/media/${id}/display`)).status, 200);
  const stranger = new Client();
  await stranger.registerParent({ name: 'Other', phone: uniquePhone() });
  assert.equal((await stranger.get(`/media/${id}/thumb`)).status, 404);
  assert.equal((await stranger.get(`/photos/${id}`)).status, 404);
  assert.equal((await (await staff('photographer')).get(`/media/${id}/thumb`)).status, 404, 'another photographer');
  assert.equal((await new Client().get(`/media/${id}/thumb`)).status, 404);

  // Parents can't delete a photographer's photo, but can delete their own.
  await parent.get(`/photos/${id}`);
  await parent.post(`/photos/${id}/delete`, {});
  assert.equal((await parent.get(`/photos/${id}`)).status, 200);
  await parent.get('/photos/upload');
  await parent.upload('/photos/upload', {}, [photo('mine.jpg')]);
  const own = Math.max(...idsIn((await parent.get('/photos?source=parent')).text));
  await parent.get(`/photos/${own}`);
  await parent.post(`/photos/${own}/delete`, {});
  assert.equal((await parent.get(`/photos/${own}`)).status, 404);
});

test('memory books: pages, photo ownership, ordering and reading', async () => {
  const parent = new Client();
  await parent.registerParent({ name: 'Jo', phone: uniquePhone() });
  await parent.get('/photos/upload');
  await parent.upload('/photos/upload', {}, [photo('1.jpg'), photo('2.jpg')]);
  const [p1, p2] = idsIn((await parent.get('/photos')).text);

  const other = new Client();
  await other.registerParent({ name: 'Kim', phone: uniquePhone() });
  await other.get('/photos/upload');
  await other.upload('/photos/upload', {}, [photo('k.jpg')]);
  const [foreign] = idsIn((await other.get('/photos')).text);

  await parent.get('/journals/new');
  const jid = (await parent.post('/journals', { title: 'Summer', theme: 'sky', pattern: 'hearts' })).location.split('/').pop();
  assert.equal(ctx.db.prepare('SELECT pattern FROM journals WHERE id = ?').get(jid).pattern, 'hearts');
  const odd = (await parent.post('/journals', { title: 'Odd', theme: 'sky', pattern: 'leopard' })).location.split('/').pop();
  assert.equal(ctx.db.prepare('SELECT pattern FROM journals WHERE id = ?').get(odd).pattern, 'plain');
  await parent.get(`/journals/${jid}/pages/new`);
  const params = new URLSearchParams({ title: 'Beach', body: 'Sandy toes', memory_date: '2026-07-01' });
  [p1, p2, foreign].forEach((id) => params.append('photo_ids', String(id)));
  await parent.req('POST', `/journals/${jid}/pages`, { params });
  await parent.post(`/journals/${jid}/pages`, { title: 'Second', body: 'Words only' });

  const reader = await parent.get(`/journals/${jid}/read`);
  assert.match(reader.text, /class="reader theme-sky pattern-hearts"/);
  assert.match(reader.text, /leaf-photos n2/, 'only the two own photos were attached');
  assert.doesNotMatch(reader.text, new RegExp(`/media/${foreign}/`));
  assert.ok(reader.text.indexOf('Beach') < reader.text.indexOf('Second'));

  const editor = await parent.get(`/journals/${jid}`);
  const secondId = editor.text.match(/id="page-(\d+)"[\s\S]*id="page-(\d+)"/)[2];
  await parent.post(`/journals/${jid}/pages/${secondId}/move`, { dir: 'up' });
  const reordered = (await parent.get(`/journals/${jid}/read`)).text;
  assert.ok(reordered.indexOf('Second') < reordered.indexOf('Beach'));

  await parent.get(`/photos/${p1}`);
  const quick = await parent.post('/journals/quick-add', { journal_id: jid, photo_id: p1 });
  assert.match(quick.location, new RegExp(`^/journals/${jid}/pages/\\d+/edit$`));
  assert.equal((await other.get(`/journals/${jid}`)).status, 404);
});

test('moving a photo to another family detaches it from the old one', async () => {
  const studio = await staff('photographer');
  const a = new Client();
  const aPhone = uniquePhone();
  await a.registerParent({ name: 'A', phone: aPhone });
  await studio.get('/studio');
  const up = await studio.upload('/studio/upload', { client: aPhone }, [photo()]);
  const pid = (await studio.get(up.location)).text.match(/name="ids" value="(\d+)"/)[1];

  await a.get('/journals/new');
  const jid = (await a.post('/journals', { title: 'Book' })).location.split('/').pop();
  await a.get(`/photos/${pid}`);
  await a.post('/journals/quick-add', { journal_id: jid, photo_id: pid });

  const mobile = uniquePhone();
  await studio.post(`/studio/photos/${pid}`, { caption: 'Oops', deliver_to: mobile });
  assert.equal((await a.get(`/photos/${pid}`)).status, 404);
  assert.doesNotMatch((await a.get(`/journals/${jid}/read`)).text, new RegExp(`/media/${pid}/`));

  const b = new Client();
  await b.registerParent({ name: 'B', phone: mobile });
  assert.equal((await b.get(`/photos/${pid}`)).status, 200);

  // The moved photo is filed in the new family's "Earlier photos" album; the family page lists albums only.
  const page = await studio.get(`/studio/clients/${encodeURIComponent(`+91${mobile}`)}`);
  assert.match(page.text, /Earlier photos/);
  assert.doesNotMatch(page.text, /All photos/);
  const album = ctx.db.prepare('SELECT a.title, a.assigned_to FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.id = ?').get(pid);
  assert.deepEqual(album, { title: 'Earlier photos', assigned_to: `+91${mobile}` });
});

// ---------- Cloudflare R2 (against a small fake S3 server) ----------

function fakeR2({ bucket, accessKeyId }) {
  const objects = new Map();
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const xml = (status, code) => { res.writeHead(status, { 'content-type': 'application/xml' }); res.end(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`); };
      if (!String(req.headers.authorization || '').includes(`Credential=${accessKeyId}/`)) return xml(403, 'InvalidAccessKeyId');
      const [, b, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
      if (b !== bucket) return xml(404, 'NoSuchBucket');
      const key = rest.join('/');
      if (req.method === 'PUT') {
        objects.set(key, { body: Buffer.concat(chunks), type: req.headers['content-type'] });
        res.writeHead(200, { etag: '"x"' });
        return res.end();
      }
      if (req.method === 'GET') {
        const o = objects.get(key);
        if (!o) return xml(404, 'NoSuchKey');
        res.writeHead(200, { 'content-type': o.type || 'application/octet-stream', 'content-length': o.body.length, etag: '"x"' });
        return res.end(o.body);
      }
      if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
      return xml(400, 'Unsupported');
    });
  });
  return { srv, objects };
}

test('superadmin connects Cloudflare R2; new photos are stored there and older ones keep working', async () => {
  const r2 = fakeR2({ bucket: 'family-photos', accessKeyId: 'GOODKEY' });
  await new Promise((r) => r2.srv.listen(0, '127.0.0.1', r));
  const endpoint = `http://127.0.0.1:${r2.srv.address().port}`;
  try {
    const parent = new Client();
    await parent.registerParent({ name: 'Rae', phone: uniquePhone() });
    await parent.get('/photos/upload');
    await parent.upload('/photos/upload', {}, [photo('local.jpg')]);
    const [localId] = idsIn((await parent.get('/photos')).text);

    const admin = await staff('admin');
    await admin.get('/admin/settings');
    const settings = { driver: 'r2', r2_account_id: 'abc123', r2_bucket: 'family-photos', r2_endpoint: endpoint };
    const bad = await admin.post('/admin/settings/storage', { ...settings, r2_access_key_id: 'WRONG', r2_secret_access_key: 's3cret' });
    assert.equal(bad.status, 400);
    assert.match(bad.text, /refused the credentials/);
    assert.equal(ctx.settings.get('storage_driver'), 'local', 'failed test changes nothing');
    assert.equal(ctx.settings.get('r2_access_key_id'), '');

    const good = await admin.post('/admin/settings/storage', { ...settings, r2_access_key_id: 'GOODKEY', r2_secret_access_key: 's3cret' });
    assert.equal(good.location, '/admin/settings');
    assert.equal(ctx.settings.get('storage_driver'), 'r2');
    assert.equal(r2.objects.size, 0, 'connection test cleaned up after itself');
    const stored = ctx.db.prepare("SELECT value FROM settings WHERE key = 'r2_secret_access_key'").get().value;
    assert.ok(stored.startsWith('v1:') && !stored.includes('s3cret'), 'secret stored encrypted');
    assert.doesNotMatch((await admin.get('/admin/settings')).text, /s3cret/, 'secret never shown again');

    // Saving again with a blank secret keeps the saved one.
    await admin.post('/admin/settings/storage', { ...settings, r2_access_key_id: 'GOODKEY', r2_secret_access_key: '' });
    assert.equal(ctx.settings.get('r2_secret_access_key'), 's3cret');

    await parent.get('/photos/upload');
    await parent.upload('/photos/upload', {}, [photo('cloud.jpg')]);
    const cloudId = Math.max(...idsIn((await parent.get('/photos')).text));
    const row = ctx.db.prepare('SELECT * FROM photos WHERE id = ?').get(cloudId);
    assert.equal(row.storage, 'r2');
    assert.equal(r2.objects.size, 3, 'original, display and thumbnail in the bucket');
    assert.ok(r2.objects.has(`thumb/${row.file_key}.webp`));
    assert.equal(fs.existsSync(path.join(dataDir, 'media', 'thumb', `${row.file_key}.webp`)), false);

    const served = await fetch(`${base}/media/${cloudId}/thumb`, { headers: { cookie: parent.cookieHeader() } });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/webp');
    assert.ok((await served.arrayBuffer()).byteLength > 100);
    assert.equal((await parent.get(`/media/${localId}/thumb`)).status, 200, 'older local photo still served');

    await parent.get(`/photos/${cloudId}`);
    await parent.post(`/photos/${cloudId}/delete`, {});
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(r2.objects.size, 0, 'deleting a photo removes it from the bucket');

    await admin.post('/admin/settings/storage', { driver: 'local' });
    assert.equal(ctx.storage.active().name, 'local');
  } finally {
    r2.srv.close();
  }
});

test('create-admin sets up a username superadmin with a chosen password', async () => {
  const { execFileSync } = require('child_process');
  const script = path.join(__dirname, '..', 'scripts', 'create-admin.js');
  const out = execFileSync(process.execPath, [script, '--username', 'TopBoss', '--set-password'], {
    env: { ...process.env, DATA_DIR: dataDir, ADMIN_PASSWORD: 'Chosen#pass1' }, encoding: 'utf8',
  });
  assert.match(out, /Created superadmin topboss/);
  assert.doesNotMatch(out, /Chosen#pass1|Temporary password/);
  const row = ctx.db.prepare("SELECT * FROM users WHERE username = 'topboss'").get();
  assert.equal(row.role, 'admin');
  assert.equal(row.must_change_password, 0, 'a chosen password needs no change at sign-in');
  assert.ok(!row.password_hash.includes('Chosen'), 'only a hash is stored');

  const c = new Client();
  assert.equal((await c.login('/login', 'TOPBOSS', 'Chosen#pass1')).location, '/admin', 'username is case-insensitive');
  assert.equal((await new Client().login('/login', 'topboss', 'wrong-pass1')).status, 401);

  // Running it again updates the password.
  execFileSync(process.execPath, [script, '--username', 'topboss', '--set-password'], {
    env: { ...process.env, DATA_DIR: dataDir, ADMIN_PASSWORD: 'Second#pass2' }, encoding: 'utf8',
  });
  assert.equal((await new Client().login('/login', 'topboss', 'Chosen#pass1')).status, 401);
  assert.equal((await new Client().login('/login', 'topboss', 'Second#pass2')).status, 302);
});

test('live mode: reload endpoint only exists when turned on; asset links carry a version', async () => {
  assert.equal((await new Client().get('/__live')).status, 404, 'off by default');
  const html = (await new Client().get('/login')).text;
  assert.match(html, /\/static\/css\/style\.css\?v=\w+/);
  assert.doesNotMatch(html, /live\.js/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-live-'));
  const live = createApp({ dataDir: dir, sessionSecret: 's', liveReload: true });
  const server = live.app.listen(0);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/__live`);
    assert.equal(res.status, 200);
    assert.match((await res.json()).id, /^\w+$/);
    assert.match(await (await fetch(`http://127.0.0.1:${port}/login`)).text(), /\/static\/js\/live\.js\?v=/);
  } finally {
    server.close();
    live.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted setup: superadmin from ADMIN_USERNAME / ADMIN_PASSWORD is created once and never overwritten', async () => {
  const { ensureAdminFromEnv } = require('../src/accounts');
  const { cleanUsername } = require('../src/helpers');
  const a = ctx.accounts;
  assert.equal(ensureAdminFromEnv(a, {}, cleanUsername), null, 'nothing to do without both values');
  assert.match(ensureAdminFromEnv(a, { ADMIN_USERNAME: 'hostboss', ADMIN_PASSWORD: 'short' }, cleanUsername), /at least 8/);
  assert.match(ensureAdminFromEnv(a, { ADMIN_USERNAME: 'HostBoss', ADMIN_PASSWORD: 'Hosted#pass1' }, cleanUsername), /Created superadmin "hostboss"/);
  assert.equal((await new Client().login('/login', 'hostboss', 'Hosted#pass1')).location, '/admin');

  // A later start with a different password leaves the account alone.
  assert.equal(ensureAdminFromEnv(a, { ADMIN_USERNAME: 'hostboss', ADMIN_PASSWORD: 'Other#pass22' }, cleanUsername), null);
  assert.equal((await new Client().login('/login', 'hostboss', 'Other#pass22')).status, 401);
  assert.equal((await new Client().login('/login', 'hostboss', 'Hosted#pass1')).status, 302);
  assert.equal((await new Client().get('/healthz')).text, 'ok');
});

test('superadmin pages use the left sidebar; other roles keep the top bar', async () => {
  const { ensureAdminFromEnv } = require('../src/accounts');
  const { cleanUsername } = require('../src/helpers');
  ensureAdminFromEnv(ctx.accounts, { ADMIN_USERNAME: 'sidebarboss', ADMIN_PASSWORD: 'Sidebar#pass1' }, cleanUsername);
  const c = new Client();
  await c.login('/login', 'sidebarboss', 'Sidebar#pass1');
  for (const url of ['/admin', '/admin/parents', '/admin/settings']) {
    const html = (await c.get(url)).text;
    assert.match(html, /<aside class="sidebar"/, url);
    assert.doesNotMatch(html, /<header class="topbar">/, url);
    assert.match(html, /class="side-link active"[^>]*aria-current=page/, `${url} marks its nav item`);
    assert.match(html, /sidebarboss/, 'username in the account area');
  }
  const landing = (await new Client().get('/')).text;
  assert.match(landing, /<header class="topbar">/);
  assert.doesNotMatch(landing, /class="sidebar"/);
});

test('AI-written memory books: superadmin connects a provider, parents get a drafted book', async () => {
  const parent = new Client();
  await parent.registerParent({ name: 'Ada', phone: uniquePhone() });
  assert.equal((await parent.get('/journals/ai')).location, '/journals/new', 'hidden until the superadmin sets it up');
  assert.doesNotMatch((await parent.get('/journals')).text, /Create with AI/);

  // Superadmin: a wrong key changes nothing; a working key turns the feature on.
  const admin = await staff('admin');
  await admin.get('/admin/settings');
  const bad = await admin.post('/admin/settings/ai', { provider: 'claude', claude_key: 'WRONG', claude_model: 'claude-opus-5-5' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /API key was refused/);
  assert.equal(ctx.settings.get('ai_provider'), '');
  assert.equal(ctx.settings.get('ai_claude_key'), '');

  const good = await admin.post('/admin/settings/ai', { provider: 'claude', claude_key: 'GOOD-KEY', claude_model: 'claude-opus-5-5' });
  assert.equal(good.location, '/admin/settings');
  assert.equal(ctx.settings.get('ai_provider'), 'claude');
  const storedKey = ctx.db.prepare("SELECT value FROM settings WHERE key = 'ai_claude_key'").get().value;
  assert.ok(storedKey.startsWith('v1:') && !storedKey.includes('GOOD-KEY'), 'key stored encrypted');
  assert.doesNotMatch((await admin.get('/admin/settings')).text, /GOOD-KEY/, 'key never shown again');
  await admin.post('/admin/settings/ai', { provider: 'claude', claude_key: '', claude_model: 'claude-sonnet-5-5' });
  assert.equal(ctx.settings.get('ai_claude_key'), 'GOOD-KEY', 'a blank key keeps the saved one');
  assert.equal(ctx.settings.get('ai_claude_model'), 'claude-sonnet-5-5');
  await admin.post('/admin/settings/ai', { provider: 'claude', claude_key: '', claude_model: 'claude-opus-5-5' });

  // Parent: a child, three photos on two dates, and one photo from another family.
  await parent.get('/children/new');
  const childId = (await parent.post('/children', { name: 'Maya', birthdate: '2025-03-14' })).location.split('/').pop();
  await parent.get('/photos/upload');
  await parent.upload('/photos/upload', {}, [photo('a.jpg'), photo('b.jpg'), photo('c.jpg')]);
  const ids = idsIn((await parent.get('/photos')).text).sort((x, y) => x - y);
  const setDate = ctx.db.prepare('UPDATE photos SET taken_on = ? WHERE id = ?');
  setDate.run('2025-06-14', ids[0]);
  setDate.run('2025-06-15', ids[1]);
  setDate.run('2025-09-01', ids[2]);
  const other = new Client();
  await other.registerParent({ name: 'Bo', phone: uniquePhone() });
  await other.get('/photos/upload');
  await other.upload('/photos/upload', {}, [photo('x.jpg')]);
  const [foreign] = idsIn((await other.get('/photos')).text);

  assert.match((await parent.get('/journals')).text, /Create with AI/);
  const form = await parent.get('/journals/ai');
  assert.equal(form.status, 200);
  assert.match(form.text, /Claude \(Anthropic\)/, 'parents are told where photos go');

  const empty = await parent.post('/journals/ai', { child_id: childId });
  assert.equal(empty.status, 400);

  fakeAi.requests.length = 0;
  const params = new URLSearchParams({ child_id: childId, theme: 'sage', pattern: 'stars', about: 'Maya’s first year' });
  [...ids, foreign].forEach((id) => params.append('photo_ids', String(id)));
  const made = await parent.req('POST', '/journals/ai', { params });
  assert.equal(made.status, 302);
  const jid = Number(made.location.split('/').pop());
  const journal = ctx.db.prepare('SELECT * FROM journals WHERE id = ?').get(jid);
  assert.equal(journal.title, 'A Little Year');
  assert.equal(journal.subtitle, 'Written with love');
  assert.equal(journal.theme, 'sage');
  assert.equal(journal.pattern, 'stars');
  assert.equal(journal.cover_photo_id, ids[0]);
  const pages = ctx.db.prepare('SELECT * FROM journal_pages WHERE journal_id = ? ORDER BY position').all(jid);
  assert.deepEqual(pages.map((p) => [p.title, p.body, p.memory_date]), [
    ['Moment 1', 'Story number 1.', '2025-06-14'],
    ['Moment 2', 'Story number 2.', '2025-09-01'],
  ]);
  const onPage = (pid) => ctx.db.prepare('SELECT photo_id FROM journal_page_photos WHERE page_id = ? ORDER BY position').all(pid).map((r) => r.photo_id);
  assert.deepEqual(onPage(pages[0].id), [ids[0], ids[1]], 'photos two days apart share a page');
  assert.deepEqual(onPage(pages[1].id), [ids[2]]);

  const [call] = fakeAi.requests;
  assert.equal(call.provider, 'claude');
  assert.equal(call.body.model, 'claude-opus-5-5');
  assert.equal(call.body.fallbacks, 'default');
  assert.equal(call.body.output_config.format.type, 'json_schema');
  const blocks = call.body.messages[0].content;
  assert.equal(blocks.filter((b) => b.type === 'image').length, 3, 'only the family’s own photos are sent');
  assert.ok(blocks.some((b) => b.type === 'text' && /Maya was 3 months old/.test(b.text)), 'ages are worked out');

  // A provider error shows a readable message and creates nothing.
  const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM journals WHERE parent_id = (SELECT parent_id FROM journals WHERE id = ?)').get(jid).n;
  const failing = new URLSearchParams({ about: 'PLEASE-FAIL' });
  failing.append('photo_ids', String(ids[0]));
  const failed = await parent.req('POST', '/journals/ai', { params: failing });
  assert.equal(failed.status, 400);
  assert.match(failed.text, /rejected the request/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM journals WHERE parent_id = (SELECT parent_id FROM journals WHERE id = ?)').get(jid).n, before);

  // Switching to OpenAI uses its own key and request format.
  await admin.get('/admin/settings');
  const openai = await admin.post('/admin/settings/ai', { provider: 'openai', openai_key: 'GOOD-KEY', openai_model: 'gpt-test-vision' });
  assert.equal(openai.location, '/admin/settings');
  fakeAi.requests.length = 0;
  await parent.get('/journals/ai');
  const viaOpenai = new URLSearchParams({ child_id: childId });
  viaOpenai.append('photo_ids', String(ids[2]));
  const made2 = await parent.req('POST', '/journals/ai', { params: viaOpenai });
  assert.equal(made2.status, 302);
  const [oaCall] = fakeAi.requests;
  assert.equal(oaCall.provider, 'openai');
  assert.equal(oaCall.body.model, 'gpt-test-vision');
  assert.equal(oaCall.body.response_format.type, 'json_schema');
  assert.ok(oaCall.body.messages[1].content.some((c) => c.type === 'image_url' && c.image_url.url.startsWith('data:image/webp;base64,')));

  await admin.post('/admin/settings/ai', { provider: '' });
  assert.equal((await parent.get('/journals/ai')).location, '/journals/new', 'turning it off hides it again');
  assert.equal(ctx.settings.get('ai_openai_key'), 'GOOD-KEY', 'keys are kept when turned off');
});

test('parents sign up and sign in with a mobile number only', async () => {
  const c = new Client();
  const login = await c.get('/login');
  assert.match(login.text, /Mobile number/);
  assert.match(login.text, /placeholder="e.g. 98765 43210"/);
  assert.doesNotMatch(login.text, /e-mail/i);
  const register = await c.get('/register');
  assert.doesNotMatch(register.text, /name="email"|e-mail/i);

  const emailOnly = await c.post('/register', { name: 'Em', email: 'em@test.dev', password: 'password123', password_confirm: 'password123' });
  assert.equal(emailOnly.status, 400);
  assert.match(emailOnly.text, /enter your mobile number/);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM users WHERE name = 'Em'").get().n, 0);

  const mobile = uniquePhone();
  const ok = await c.post('/register', { name: 'Mo', phone: mobile, email: 'ignored@test.dev', password: 'password123', password_confirm: 'password123' });
  assert.equal(ok.location, '/home');
  assert.equal(ctx.db.prepare("SELECT email FROM users WHERE name = 'Mo'").get().email, null, 'an e-mail sent anyway is not stored');
});

test('invite only: families join the waitlist and the superadmin invites them', async () => {
  const admin = await staff('admin');
  await admin.get('/admin/settings');
  await admin.post('/admin/settings/general', { country_code: '91' }); // sign-up off
  try {
    const visitor = new Client();
    const page = await visitor.get('/register');
    assert.match(page.text, /Join the waitlist/);
    assert.doesNotMatch(page.text, /name="password"/);

    assert.equal((await visitor.post('/waitlist', { name: 'Neha', phone: '12' })).status, 400);
    const mobile = uniquePhone();
    const joined = await visitor.post('/waitlist', { name: 'Neha Rao', phone: mobile });
    assert.equal(joined.status, 200);
    assert.match(joined.text, /You’re on the list, Neha/);
    await visitor.post('/waitlist', { name: 'Neha R', phone: `+91 ${mobile}` });
    const rows = ctx.db.prepare('SELECT * FROM waitlist WHERE phone = ?').all(`+91${mobile}`);
    assert.equal(rows.length, 1, 'joining twice keeps one entry');
    assert.equal(rows[0].name, 'Neha R');

    // Someone who already has an account is sent to sign in.
    const taken = await visitor.post('/waitlist', { name: 'Admin', phone: (await staffPhone()) });
    assert.equal(taken.status, 400);

    const list = await admin.get('/admin/waitlist');
    assert.match(list.text, /Neha R/);
    const invited = await admin.post(`/admin/waitlist/${rows[0].id}/invite`, {});
    assert.equal(invited.status, 200);
    assert.match(invited.text, /Invite ready/);
    const password = invited.text.match(/class="creds-pass">([^<]+)</)[1];
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM waitlist WHERE id = ?').get(rows[0].id).n, 0);

    const family = new Client();
    const signedIn = await family.login('/login', mobile, password);
    assert.equal(signedIn.location, '/account/password', 'invited families choose their own password first');

    ctx.db.prepare("INSERT INTO waitlist (name, phone) VALUES ('Gone', '+919000000001')").run();
    const goneId = ctx.db.prepare("SELECT id FROM waitlist WHERE name = 'Gone'").get().id;
    await admin.get('/admin/waitlist');
    await admin.post(`/admin/waitlist/${goneId}/remove`, {});
    assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM waitlist WHERE name = 'Gone'").get().n, 0);
    assert.equal((await visitor.get('/admin/waitlist')).status === 200, false, 'only the superadmin sees the waitlist');
  } finally {
    ctx.settings.setMany({ parent_signup: '1' });
  }

  async function staffPhone() {
    const mobile = uniquePhone();
    ctx.accounts.create({ name: 'Has account', phone: `+91${mobile}`, password: 'password123', role: 'parent' });
    return mobile;
  }
});

test('contact us: messages are saved for the superadmin, never e-mailed', async () => {
  const visitor = new Client();
  const page = await visitor.get('/contact');
  assert.equal(page.status, 200);
  assert.match(page.text, /We’d love to hear from you/);
  assert.match((await visitor.get('/')).text, /href="\/contact"/, 'linked from the footer');

  const bad = await visitor.post('/contact', { name: 'Riya', phone: '98', topic: 'question', message: 'Hello there, a question.' });
  assert.equal(bad.status, 400);
  assert.equal((await visitor.post('/contact', { name: 'Riya', phone: uniquePhone(), topic: 'nope', message: 'Hello there, a question.' })).status, 400);
  assert.equal((await visitor.post('/contact', { name: 'Riya', phone: uniquePhone(), topic: 'question', message: 'Hi' })).status, 400);

  const mobile = uniquePhone();
  const sent = await visitor.post('/contact', { name: 'Riya Shah', phone: mobile, topic: 'photographer', message: 'I run a studio <b>in Pune</b>\nand would like to join.' });
  assert.equal(sent.status, 200);
  assert.match(sent.text, /Thank you, Riya/);
  const row = ctx.db.prepare('SELECT * FROM contact_messages WHERE phone = ?').get(`+91${mobile}`);
  assert.equal(row.topic, 'photographer');
  assert.equal(row.status, 'new');
  assert.equal(row.user_id, null);

  // Bots that fill in the hidden field get a thank-you and nothing is stored.
  await visitor.post('/contact', { name: 'Bot', phone: uniquePhone(), topic: 'other', message: 'Buy cheap things now!!', website: 'spam.example' });
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM contact_messages WHERE name = 'Bot'").get().n, 0);

  // A signed-in parent's details are filled in and their account is linked.
  const parent = new Client();
  const parentPhone = uniquePhone();
  await parent.registerParent({ name: 'Pia', phone: parentPhone });
  assert.match((await parent.get('/contact')).text, /value="Pia"/);
  await parent.post('/contact', { name: 'Pia', phone: parentPhone, topic: 'account', message: 'I cannot find my photos.' });
  assert.ok(ctx.db.prepare("SELECT user_id FROM contact_messages WHERE name = 'Pia'").get().user_id);

  // Only the superadmin can read them; text is shown safely.
  assert.notEqual((await parent.get('/admin/messages')).status, 200);
  const admin = await staff('admin');
  const inbox = await admin.get('/admin/messages');
  assert.match(inbox.text, /Riya Shah/);
  assert.match(inbox.text, /&lt;b&gt;in Pune&lt;\/b&gt;/);
  assert.match(inbox.text, /I’m a photographer/);

  await admin.post(`/admin/messages/${row.id}/status`, { status: 'done' });
  assert.equal(ctx.db.prepare('SELECT status FROM contact_messages WHERE id = ?').get(row.id).status, 'done');
  assert.doesNotMatch((await admin.get('/admin/messages')).text, /Riya Shah/, 'done messages leave the New tab');
  assert.match((await admin.get('/admin/messages?status=done')).text, /Riya Shah/);
  await admin.post(`/admin/messages/${row.id}/delete`, { from: 'done' });
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM contact_messages WHERE id = ?').get(row.id).n, 0);
});
