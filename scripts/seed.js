'use strict';

/**
 * Fill the app with demo data so you can click around:
 *   superadmin    admin@demo.test  / demo1234   (sign in at /admin/login)
 *   photographer  studio@demo.test / demo1234   (sign in at /studio/login)
 *   parent        98765 43210 or parent@demo.test / demo1234
 * Photos are generated illustrations (no real people).
 */
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { openDb } = require('../src/db');
const { Storage } = require('../src/storage');
const { Settings } = require('../src/settings');
const { makeAccounts } = require('../src/accounts');
const { ingestUploads } = require('../src/ingest');

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const db = openDb(path.join(dataDir, 'app.db'));
// Seeded photos always go to local disk (the settings key isn't needed for that).
const storage = new Storage(path.join(dataDir, 'media'), new Settings(db, 'seed'));
const accounts = makeAccounts(db);
const PASSWORD = 'demo1234';

const PALETTES = [
  ['#ffd6a5', '#ff9b85', '#7fb7be'], ['#a8dadc', '#457b9d', '#f1faee'], ['#f2cc8f', '#e07a5f', '#81b29a'],
  ['#cdb4db', '#ffc8dd', '#bde0fe'], ['#fefae0', '#dda15e', '#606c38'], ['#caf0f8', '#90e0ef', '#ffb703'],
  ['#ffcad4', '#f4acb7', '#9d8189'], ['#d8f3dc', '#95d5b2', '#2d6a4f'], ['#ffe5ec', '#ffb3c6', '#fb6f92'],
];

function scene(i, label) {
  const [sky, ground, accent] = PALETTES[i % PALETTES.length];
  const sunX = 200 + ((i * 137) % 800);
  const w = i % 3 === 0 ? 1200 : 1600;
  const h = i % 3 === 0 ? 1500 : 1100;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#s)"/>
    <circle cx="${sunX}" cy="${h * 0.25}" r="${90 + (i % 4) * 20}" fill="${accent}" opacity=".85"/>
    <path d="M0 ${h * 0.72} Q ${w * 0.3} ${h * 0.55} ${w * 0.55} ${h * 0.7} T ${w} ${h * 0.66} V ${h} H 0 Z" fill="${ground}"/>
    <path d="M0 ${h * 0.84} Q ${w * 0.4} ${h * 0.74} ${w} ${h * 0.86} V ${h} H 0 Z" fill="${accent}" opacity=".55"/>
    <g transform="translate(${w * 0.62} ${h * 0.52})"><circle r="46" fill="#fff" opacity=".9"/><circle cx="-14" cy="-6" r="5" fill="#333"/><circle cx="14" cy="-6" r="5" fill="#333"/><path d="M-16 14 Q0 30 16 14" stroke="#333" stroke-width="5" fill="none" stroke-linecap="round"/></g>
    <text x="50%" y="${h * 0.94}" text-anchor="middle" font-family="Georgia, serif" font-size="${w / 22}" fill="#fff" opacity=".9">${label}</text>
  </svg>`);
}

async function makeFiles(labels, offset) {
  const files = [];
  for (let k = 0; k < labels.length; k += 1) {
    const p = path.join(storage.tmpDir, `seed-${crypto.randomBytes(6).toString('hex')}.jpg`);
    await sharp(scene(offset + k, labels[k])).jpeg({ quality: 86 }).toFile(p);
    files.push({ path: p, originalname: `${labels[k].toLowerCase().replace(/\W+/g, '-')}.jpg` });
  }
  return files;
}

function user(name, email, role, studioName, phone = null) {
  const existing = accounts.find({ email });
  if (existing) return existing.id;
  return accounts.create({ name, email, phone, password: PASSWORD, role, studioName }).id;
}

async function main() {
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get('parent@demo.test')) {
    console.log('Demo data already exists. Delete the data folder to start over.');
    return;
  }
  const ctx = { db, storage };
  user('Demo Admin', 'admin@demo.test', 'admin');
  const studioId = user('Sam Okafor', 'studio@demo.test', 'photographer', 'Sunny Day Studio');
  const parentId = user('Alex Rivera', 'parent@demo.test', 'parent', null, '+919876543210');
  const addChild = db.prepare('INSERT INTO children (parent_id, name, birthdate) VALUES (?, ?, ?)');
  const maya = Number(addChild.run(parentId, 'Maya', '2025-03-14').lastInsertRowid);
  const leo = Number(addChild.run(parentId, 'Leo', '2022-08-02').lastInsertRowid);

  const shoot = async (labels, offset, fields) => ingestUploads(ctx, await makeFiles(labels, offset), fields);
  const studio = { uploadedBy: studioId, source: 'photographer', parentId, assignedTo: '+919876543210' };
  const own = { uploadedBy: parentId, source: 'parent', parentId };

  const newborn = await shoot(['Hello world', 'Tiny toes', 'Sleepy smile'], 0,
    { ...studio, childId: maya, caption: 'Newborn session', takenOn: '2025-03-28' });
  const spring = await shoot(['Spring picnic', 'Big brother', 'Dandelions'], 3,
    { ...studio, caption: 'Spring family session', takenOn: '2026-04-19' });
  db.prepare('UPDATE photos SET child_id = ? WHERE id = ?').run(leo, spring.saved[1]);
  const fresh = await shoot(['Autumn leaves', 'Pumpkin patch'], 6,
    { ...studio, childId: maya, caption: 'Autumn mini-session', takenOn: '2026-10-25' });
  db.prepare('UPDATE photos SET seen = 1 WHERE id IN (' + [...newborn.saved, ...spring.saved].join(',') + ')').run();

  const first = await shoot(['First bath', 'Rolling over', 'First tooth!'], 8, { ...own, childId: maya });
  ['2025-04-02', '2025-07-20', '2025-10-03'].forEach((d, k) => db.prepare('UPDATE photos SET taken_on = ? WHERE id = ?').run(d, first.saved[k]));
  const steps = await shoot(['First steps', 'Cake smash'], 11, { ...own, childId: maya, takenOn: '2026-03-14', caption: 'Turning one' });
  const leoPics = await shoot(['Sandcastle', 'Bike ride', 'Dino museum'], 13, { ...own, childId: leo });
  ['2025-07-08', '2026-05-30', '2026-11-12'].forEach((d, k) => db.prepare('UPDATE photos SET taken_on = ? WHERE id = ?').run(d, leoPics.saved[k]));

  // A family without an account yet: these appear when someone signs up with 91234 56789.
  await shoot(['Garden party', 'Twins!'], 16, { uploadedBy: studioId, source: 'photographer', assignedTo: '+919123456789', caption: 'Garden session', takenOn: '2026-09-07' });

  const journalId = Number(db.prepare('INSERT INTO journals (parent_id, child_id, title, subtitle, theme, cover_photo_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(parentId, maya, 'Maya’s First Year', 'Little hands, big adventures', 'blush', newborn.saved[2]).lastInsertRowid);
  const pages = [
    ['Hello, little one', '2025-03-14', 'You arrived at 6:42 on a rainy Friday morning, and the whole room went quiet.\n\nYour brother asked if we could keep you. We said yes.', [newborn.saved[0], newborn.saved[1]]],
    ['Splish splash', '2025-04-02', 'Your first bath at home. You were furious for about ten seconds, then decided it was the best thing ever.', [first.saved[0]]],
    ['A tooth appears!', '2025-10-03', '', [first.saved[2], first.saved[1], spring.saved[0]]],
    ['One whole year', '2026-03-14', 'Three wobbly steps across the living room, straight into Leo’s arms. Then cake. So much cake.', [steps.saved[0], steps.saved[1]]],
  ];
  const addPage = db.prepare('INSERT INTO journal_pages (journal_id, position, title, memory_date, body) VALUES (?, ?, ?, ?, ?)');
  const addPhoto = db.prepare('INSERT INTO journal_page_photos (page_id, photo_id, position) VALUES (?, ?, ?)');
  pages.forEach(([title, date, body, photos], k) => {
    const pageId = addPage.run(journalId, k + 1, title, date, body).lastInsertRowid;
    photos.forEach((id, n) => addPhoto.run(pageId, id, n));
  });

  console.log(`Demo data created (${fresh.saved.length} unseen studio photos waiting for the parent).`);
  console.log(`  Superadmin:   admin@demo.test / ${PASSWORD}    at /admin/login`);
  console.log(`  Photographer: studio@demo.test / ${PASSWORD}   at /studio/login`);
  console.log(`  Parent:       98765 43210 (or parent@demo.test) / ${PASSWORD}   at /login`);
  console.log('  Sign up as a parent with mobile 91234 56789 to see waiting photos get claimed.');
}

main().catch((err) => { console.error(err); process.exit(1); });
