// Auth: bcrypt password hashing + JWT bearer sessions (spec 2.1).
// Sessions are stored so logout / deactivation can invalidate them for real.
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { db } = require('./db');
const { nowMs } = require('./utils');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '30d';

function hashPassword(pw) {
  return bcrypt.hashSync(pw, 10);
}
function checkPassword(pw, hash) {
  return bcrypt.compareSync(pw, hash);
}

function issueToken(userId) {
  const jti = crypto.randomUUID();
  const token = jwt.sign({ sub: userId, jti }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  const decoded = jwt.decode(token);
  db.prepare('INSERT INTO sessions (jti, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(jti, userId, nowMs(), decoded.exp * 1000);
  return token;
}
function revokeToken(jti) {
  db.prepare('DELETE FROM sessions WHERE jti = ?').run(jti);
}
function revokeAllForUser(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

function authMiddleware(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ bizCode: 40101, message: 'Missing bearer token' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ bizCode: 40102, message: 'Invalid or expired token' });
  }
  const session = db.prepare('SELECT * FROM sessions WHERE jti = ?').get(payload.jti);
  if (!session) return res.status(401).json({ bizCode: 40103, message: 'Session ended — log in again' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user || user.status !== 'ACTIVE') {
    return res.status(403).json({ bizCode: 40301, message: 'Account is not active' });
  }
  req.user = user;
  req.jti = payload.jti;
  next();
}

module.exports = { hashPassword, checkPassword, issueToken, revokeToken, revokeAllForUser, authMiddleware };
