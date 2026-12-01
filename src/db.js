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
CREATE INDEX IF NOT EXISTS idx_rounds_user ON game_rounds(user_id, created_at DESC);
`);

// ---------------------------------------------------------------- bet tickets
// v1.2.0 storage (BET_TICKET_STORAGE_SCHEMA.md §3/§4/§6), adapted from the
// spec's Postgres DDL to SQLite: TEXT/INTEGER/REAL, epoch-ms integers for
// timestamps, integer pesewas for money. Enums are enforced in code.
// Fresh DBs get the spec-shaped tables directly; v1.1.0 DBs (bet_orders /
// bet_selections with bet_order_id) are migrated in place, keeping every row.
function tableExists(name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function columnsOf(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
}
function hasColumn(table, col) {
  return columnsOf(table).includes(col);
}
function renameColumn(table, from, to) {
  if (hasColumn(table, from) && !hasColumn(table, to)) {
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  }
}
function addColumn(table, def) {
  const col = def.trim().split(/\s+/)[0];
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
}

function migrateBetTables() {
  // --- v1.1.0 -> v1.2.0: bet_orders -> bet_tickets ---
  if (tableExists('bet_orders') && !tableExists('bet_tickets')) {
    db.exec('ALTER TABLE bet_orders RENAME TO bet_tickets');
  }
  if (tableExists('bet_tickets')) {
    renameColumn('bet_tickets', 'total_stake_minor', 'total_stake_pesewas');
    renameColumn('bet_tickets', 'accumulator_bonus_minor', 'accumulator_bonus_pesewas');
    renameColumn('bet_tickets', 'potential_win_minor', 'potential_win_pesewas');
    renameColumn('bet_tickets', 'actual_payout_minor', 'actual_payout_pesewas');
    renameColumn('bet_tickets', 'cashout_value_minor', 'cashout_value_pesewas');
    addColumn('bet_tickets', "currency TEXT NOT NULL DEFAULT 'GHS'");
    addColumn('bet_tickets', 'system_size INTEGER');
    addColumn('bet_tickets', 'updated_at INTEGER NOT NULL DEFAULT 0');
    // Backfill updated_at from created_at for migrated rows.
    db.exec('UPDATE bet_tickets SET updated_at = created_at WHERE updated_at = 0');
  } else {
    db.exec(`
CREATE TABLE bet_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL UNIQUE,
  bet_type TEXT NOT NULL,
  system_size INTEGER,
  status TEXT NOT NULL DEFAULT 'OPEN',
  currency TEXT NOT NULL DEFAULT 'GHS',
  total_stake_pesewas INTEGER NOT NULL CHECK (total_stake_pesewas > 0),
  total_odds REAL NOT NULL DEFAULT 0 CHECK (total_odds >= 0),
  accumulator_bonus_pesewas INTEGER NOT NULL DEFAULT 0 CHECK (accumulator_bonus_pesewas >= 0),
  potential_win_pesewas INTEGER NOT NULL DEFAULT 0 CHECK (potential_win_pesewas >= 0),
  actual_payout_pesewas INTEGER NOT NULL DEFAULT 0 CHECK (actual_payout_pesewas >= 0),
  can_cashout INTEGER NOT NULL DEFAULT 0,
  cashout_value_pesewas INTEGER NOT NULL DEFAULT 0 CHECK (cashout_value_pesewas >= 0),
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  updated_at INTEGER NOT NULL
);`);
  }

  // --- v1.1.0 -> v1.2.0: bet_selections.bet_order_id -> bet_id + new columns ---
  if (tableExists('bet_selections')) {
    renameColumn('bet_selections', 'bet_order_id', 'bet_id');
    addColumn('bet_selections', 'position INTEGER NOT NULL DEFAULT 0');
    addColumn('bet_selections', 'selection_type TEXT');
    addColumn('bet_selections', 'pick TEXT');
    addColumn('bet_selections', 'final_score TEXT');
    addColumn('bet_selections', 'match_tracker INTEGER NOT NULL DEFAULT 0');
    addColumn('bet_selections', 'settled_message TEXT');
    addColumn('bet_selections', 'created_at INTEGER NOT NULL DEFAULT 0');
    addColumn('bet_selections', 'updated_at INTEGER NOT NULL DEFAULT 0');
    // Backfill position (0-based, in original insertion order per ticket) and
    // timestamps (from the parent ticket's created_at) for migrated rows.
    const rows = db.prepare('SELECT id, bet_id FROM bet_selections ORDER BY bet_id, rowid').all();
    const posByBet = {};
    const updPos = db.prepare('UPDATE bet_selections SET position = ? WHERE id = ?');
    for (const row of rows) {
      const pos = posByBet[row.bet_id] || 0;
      updPos.run(pos, row.id);
      posByBet[row.bet_id] = pos + 1;
    }
    db.exec(`UPDATE bet_selections SET created_at = COALESCE(
        (SELECT created_at FROM bet_tickets WHERE bet_tickets.id = bet_selections.bet_id), 0),
      updated_at = COALESCE(
        (SELECT created_at FROM bet_tickets WHERE bet_tickets.id = bet_selections.bet_id), 0)
      WHERE created_at = 0`);
    // Migrated rows had no pick: keep the settled outcome as the pick.
    db.exec("UPDATE bet_selections SET pick = outcome WHERE pick IS NULL");
  } else {
    db.exec(`
CREATE TABLE bet_selections (
  id TEXT PRIMARY KEY,
  bet_id TEXT NOT NULL REFERENCES bet_tickets(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  match_start_time INTEGER NOT NULL,
  selection_type TEXT,
  market_id TEXT NOT NULL,
  pick TEXT,
  outcome TEXT NOT NULL DEFAULT '',
  odds REAL NOT NULL CHECK (odds >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING',
  final_score TEXT,
  match_tracker INTEGER NOT NULL DEFAULT 0,
  settled_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);
  }

  // --- indexes (spec §6) ---
  db.exec('DROP INDEX IF EXISTS idx_bets_user');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bet_tickets_user_created ON bet_tickets(user_id, created_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_bet_tickets_user_status_created ON bet_tickets(user_id, status, created_at DESC)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bet_selections_bet_position ON bet_selections(bet_id, position)');
}
migrateBetTables();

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
