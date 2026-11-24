// SQLite store (Node built-in node:sqlite — no native addons, no extra deps).
// One file: sportybet.db next to the project. Tables mirror spec section 1.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, '..', 'sportybet.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  phone_country_code TEXT NOT NULL,
  phone_e164 TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT,
  birthday TEXT,
  avatar TEXT NOT NULL DEFAULT 'common/avatar/15.png',
  avatar_frame_applied INTEGER NOT NULL DEFAULT 0,
  avatar_frame_large_url TEXT,
  avatar_frame_small_url TEXT,
  theme TEXT NOT NULL DEFAULT 'Light',
  nickname_verified INTEGER NOT NULL DEFAULT 0,
  loyalty_current_tier INTEGER NOT NULL DEFAULT 0,
  loyalty_history_highest_tier INTEGER NOT NULL DEFAULT 0,
  loyalty_life_wager_minor INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  create_time INTEGER NOT NULL,
  last_login_time INTEGER
);
CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  currency TEXT NOT NULL DEFAULT 'GHS',
  available_minor INTEGER NOT NULL DEFAULT 0,
  bonus_minor INTEGER NOT NULL DEFAULT 0,
  withdrawable_minor INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  fee_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'GHS',
  channel TEXT,
  account_number TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  balance_before_minor INTEGER NOT NULL,
  balance_after_minor INTEGER NOT NULL,
  meta TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE TABLE IF NOT EXISTS bet_orders (
  id TEXT PRIMARY KEY,
  ticket_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  bet_type TEXT NOT NULL,
  total_stake_minor INTEGER NOT NULL,
  total_odds REAL NOT NULL,
  accumulator_bonus_minor INTEGER NOT NULL DEFAULT 0,
  potential_win_minor INTEGER NOT NULL,
  actual_payout_minor INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OPEN',
  can_cashout INTEGER NOT NULL DEFAULT 1,
  cashout_value_minor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);
CREATE TABLE IF NOT EXISTS bet_selections (
  id TEXT PRIMARY KEY,
  bet_order_id TEXT NOT NULL REFERENCES bet_orders(id),
  event_id TEXT NOT NULL,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  market_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  odds REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  match_start_time INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS game_rounds (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  wager_minor INTEGER NOT NULL,
  multiplier REAL,
  payout_minor INTEGER NOT NULL DEFAULT 0,
  net_minor INTEGER,
  is_win INTEGER,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  provably_fair_seed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);
CREATE TABLE IF NOT EXISTS game_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  game_id TEXT NOT NULL,
  payout_minor INTEGER NOT NULL,
  multiplier REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  jti TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bets_user ON bet_orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rounds_user ON game_rounds(user_id, created_at DESC);
`);

// Lightweight migration: SYSTEM bets need a column older DBs lack.
try { db.exec('ALTER TABLE bet_orders ADD COLUMN system_size INTEGER'); } catch {}

// Run fn() inside a single SQLite transaction. Any throw rolls everything back —
// this is what makes wallet debits/credits atomic with their ledger row (spec 2.2).
function atomic(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { db, atomic };
