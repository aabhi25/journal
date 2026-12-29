'use strict';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseDate(s) {
  if (!s || !ISO_DATE.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 ? { y, m, d } : null;
}

/** Normalise a form date field to YYYY-MM-DD or null. */
function cleanDate(s) {
  s = (s || '').trim().slice(0, 10);
  return parseDate(s) ? s : null;
}

function formatDate(s, style = 'long') {
  const p = parseDate(String(s || '').slice(0, 10));
  if (!p) return '';
  if (style === 'month') return `${MONTHS[p.m - 1]} ${p.y}`;
  if (style === 'short') return `${MONTHS[p.m - 1].slice(0, 3)} ${p.d}, ${p.y}`;
  return `${MONTHS[p.m - 1]} ${p.d}, ${p.y}`;
}

/** "2 years, 3 months" — the child's age on a given day (default today). */
function ageOn(birthdate, onDate) {
  const b = parseDate(birthdate);
  const today = new Date();
  const o = parseDate(onDate) || { y: today.getFullYear(), m: today.getMonth() + 1, d: today.getDate() };
  if (!b) return '';
  let months = (o.y - b.y) * 12 + (o.m - b.m);
  if (o.d < b.d) months -= 1;
  if (months < 0) return '';
  if (months === 0) {
    const days = Math.round((Date.UTC(o.y, o.m - 1, o.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86400000);
    if (days < 14) return days === 1 ? '1 day' : `${days} days`;
    const weeks = Math.floor(days / 7);
    return `${weeks} weeks`;
  }
  const years = Math.floor(months / 12);
  const rem = months % 12;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (years === 0) return plural(rem, 'month');
  return rem ? `${plural(years, 'year')}, ${plural(rem, 'month')}` : plural(years, 'year');
}

function str(v, max = 200) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function intOrNull(v) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function cleanEmail(v) {
  const e = str(v, 254).toLowerCase();
  return EMAIL.test(e) ? e : null;
}

/**
 * Normalise a mobile number to +<country><number>. A 10-digit number typed
 * without a country code gets the configured default (e.g. 91 for India).
 */
function cleanPhone(v, countryCode = '') {
  const raw = String(v == null ? '' : v).trim();
  if (!raw || /[a-z@]/i.test(raw)) return null;
  let plus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (!plus && digits.startsWith('00')) { digits = digits.slice(2); plus = true; }
  if (!plus) {
    digits = digits.replace(/^0+/, '');
    const cc = String(countryCode || '').replace(/\D/g, '');
    if (cc && digits.length === 10) digits = cc + digits;
  }
  return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;
function cleanUsername(v) {
  const u = str(v, 32).toLowerCase();
  return USERNAME.test(u) && /[a-z]/.test(u) ? u : null;
}

/** Sign-in field -> { email }, { username } or { phone } (with .value), or null. */
/** "+919876543210" -> "+91 98765 43210" for display; other numbers are left as they are. */
function formatPhone(phone) {
  const m = /^\+91(\d{5})(\d{5})$/.exec(String(phone || ''));
  return m ? `+91 ${m[1]} ${m[2]}` : String(phone || '');
}

function parseIdentifier(v, countryCode) {
  const s = str(v, 254);
  if (s.includes('@')) {
    const email = cleanEmail(s);
    return email ? { email, value: email } : null;
  }
  if (/[a-z]/i.test(s)) {
    const username = cleanUsername(s);
    return username ? { username, value: username } : null;
  }
  const phone = cleanPhone(s, countryCode);
  return phone ? { phone, value: phone } : null;
}

/** Easy-to-read temporary password, e.g. "K7PM-Q2XD" (no 0/O/1/I/L). */
function tempPassword() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = require('crypto').randomBytes(8);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

/** Only allow same-site relative redirects. */
function safeNext(v, fallback) {
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : fallback;
}

/** Group photos into month sections for timeline display. */
function groupByMonth(photos) {
  const groups = [];
  for (const p of photos) {
    const label = formatDate(p.taken_on || p.created_at, 'month') || 'Undated';
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.photos.push(p);
    else groups.push({ label, photos: [p] });
  }
  return groups;
}

/** "Maya was 2 weeks old" / "The day Maya was born" — or '' if unknown. */
function ageLine(name, birthdate, onDate) {
  const age = ageOn(birthdate, onDate);
  if (!age) return '';
  if (age === '0 days') return `The day ${name} was born`;
  return `${name} was ${age} old`;
}

const THEMES = {
  classic: 'Classic cream',
  blush: 'Blush pink',
  sky: 'Sky blue',
  sage: 'Sage green',
};

// Patterns printed on the pages and cover, in the theme's accent colour.
const PATTERNS = {
  plain: 'Plain',
  dots: 'Polka dots',
  gingham: 'Gingham',
  stripes: 'Pinstripe',
  hearts: 'Hearts',
  stars: 'Stars',
  botanical: 'Botanical',
  confetti: 'Confetti',
};

module.exports = {
  formatPhone,
  cleanDate, formatDate, ageOn, ageLine, str, intOrNull, cleanEmail, cleanPhone, cleanUsername, parseIdentifier, tempPassword,
  safeNext, groupByMonth, THEMES, PATTERNS,
};
