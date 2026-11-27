// Money + phone + reference helpers.
// Money is stored as INTEGER pesewas in the DB (no float errors).
// The API speaks decimal GHS with 2 places, e.g. 125.50.
const crypto = require('crypto');

function toMinor(ghs) {
  const n = Number(ghs);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}
function toMajor(minor) {
  return Number((minor / 100).toFixed(2));
}
function isMoney(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && Math.round(n * 100) === n * 100;
}

// Ghana mobile: 0XXXXXXXXX (10 digits) or +233XXXXXXXXX / 233XXXXXXXXX.
// Normalises to E.164, e.g. 0549396154 -> +233549396154.
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const d = raw.replace(/[\s-]/g, '');
  let national = null;
  if (/^0\d{9}$/.test(d)) national = d.slice(1);
  else if (/^\d{9}$/.test(d)) national = d; // spec's own example: 549396154
  else if (/^\+233\d{9}$/.test(d)) national = d.slice(4);
  else if (/^233\d{9}$/.test(d)) national = d.slice(3);
  if (!national) return null;
  return { e164: `+233${national}`, national, countryCode: '233' };
}

function isEmail(v) {
  return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
}

// "Kofi Mensah" -> { firstName: "Kofi", lastName: "Mensah" };
// a single word -> { firstName: word, lastName: "" }.
function splitAccountName(name) {
  const parts = String(name).trim().split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

function newId() {
  return crypto.randomUUID();
}
function newRef(prefix) {
  // DEP-178829148 style public reference from the spec.
  return `${prefix}-${String(Math.floor(100000000 + Math.random() * 900000000))}`;
}
function ticketCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
function nowMs() {
  return Date.now();
}

// Loyalty tiers (spec 2.7: Tier 0 = GHS 0, Tier 1 = GHS 500,
// Tier 2 = GHS 2,500, Tier 3 = GHS 10,000, then extended the same way).
const TIERS = [
  { tier: 0, name: 'Standard', minLifeWagerMinor: 0 },
  { tier: 1, name: 'Bronze', minLifeWagerMinor: 50000 },
  { tier: 2, name: 'Silver', minLifeWagerMinor: 250000 },
  { tier: 3, name: 'Gold', minLifeWagerMinor: 1000000 },
  { tier: 4, name: 'Platinum', minLifeWagerMinor: 2500000 },
  { tier: 5, name: 'Diamond', minLifeWagerMinor: 5000000 },
];
function tierForLifeWager(lifeMinor) {
  let t = TIERS[0];
  for (const cand of TIERS) if (lifeMinor >= cand.minLifeWagerMinor) t = cand;
  return t;
}
function nextTier(current) {
  return TIERS.find((t) => t.tier === current + 1) || null;
}

module.exports = {
  toMinor, toMajor, isMoney, normalizePhone, isEmail, splitAccountName, newId, newRef, ticketCode,
  nowMs, TIERS, tierForLifeWager, nextTier,
};
