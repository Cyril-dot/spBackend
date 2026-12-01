// Migration check (run by test/test.js, not standalone):
// builds a throwaway v1.1.0-shaped DB (bet_orders / bet_selections with
// bet_order_id), then loads the new src/db.js against it and confirms the
// old bet reads back through the app (GET /api/bets/:ticketCode).
// Usage: node test/migrate-check.js <db-path> <port>
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.argv[2];
const PORT = Number(process.argv[3] || 3124);
for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(`${DB_PATH}${suffix}`); } catch {} }

const old = new DatabaseSync(DB_PATH);
old.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL, phone_country_code TEXT NOT NULL,
  phone_e164 TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  first_name TEXT NOT NULL, last_name TEXT NOT NULL, email TEXT, birthday TEXT,
  avatar TEXT NOT NULL DEFAULT 'common/avatar/15.png', avatar_frame_applied INTEGER NOT NULL DEFAULT 0,
  avatar_frame_large_url TEXT, avatar_frame_small_url TEXT, theme TEXT NOT NULL DEFAULT 'Light',
  nickname_verified INTEGER NOT NULL DEFAULT 0, loyalty_current_tier INTEGER NOT NULL DEFAULT 0,
  loyalty_history_highest_tier INTEGER NOT NULL DEFAULT 0, loyalty_life_wager_minor INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE', create_time INTEGER NOT NULL, last_login_time INTEGER
);
CREATE TABLE wallets (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  currency TEXT NOT NULL DEFAULT 'GHS', available_minor INTEGER NOT NULL DEFAULT 0,
  bonus_minor INTEGER NOT NULL DEFAULT 0, withdrawable_minor INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE bet_orders (
  id TEXT PRIMARY KEY, ticket_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id), bet_type TEXT NOT NULL,
  total_stake_minor INTEGER NOT NULL, total_odds REAL NOT NULL,
  accumulator_bonus_minor INTEGER NOT NULL DEFAULT 0, potential_win_minor INTEGER NOT NULL,
  actual_payout_minor INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'OPEN',
  can_cashout INTEGER NOT NULL DEFAULT 1, cashout_value_minor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, settled_at INTEGER, system_size INTEGER
);
CREATE TABLE bet_selections (
  id TEXT PRIMARY KEY, bet_order_id TEXT NOT NULL REFERENCES bet_orders(id),
  event_id TEXT NOT NULL, home_team TEXT NOT NULL, away_team TEXT NOT NULL,
  market_id TEXT NOT NULL, outcome TEXT NOT NULL, odds REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', match_start_time INTEGER NOT NULL
);
CREATE TABLE sessions (
  jti TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
`);
old.prepare(`INSERT INTO users (id, phone, phone_country_code, phone_e164, password_hash,
  first_name, last_name, create_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  .run('mig-user-1', '549396154', '233', '+233549396154', 'x', 'Mig', 'User', 1764559200000);
old.prepare('INSERT INTO wallets (id, user_id, currency, updated_at) VALUES (?, ?, ?, ?)')
  .run('mig-wallet-1', 'mig-user-1', 'GHS', 1764559200000);
old.prepare(`INSERT INTO bet_orders (id, ticket_code, user_id, bet_type, total_stake_minor,
  total_odds, accumulator_bonus_minor, potential_win_minor, actual_payout_minor, status,
  can_cashout, cashout_value_minor, created_at, settled_at, system_size)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  .run('mig-bet-1', 'MIG001', 'mig-user-1', 'MULTIPLE', 2000, 2.5, 0, 5000, 0, 'OPEN', 1, 3500, 1764559200000, null, null);
const insSel = old.prepare(`INSERT INTO bet_selections (id, bet_order_id, event_id, home_team,
  away_team, market_id, outcome, odds, status, match_start_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
insSel.run('mig-sel-1', 'mig-bet-1', 'sr:match:1', 'Hearts', 'Kotoko', '1X2', 'Home', 1.25, 'PENDING', 1764560000000);
insSel.run('mig-sel-2', 'mig-bet-1', 'sr:match:2', 'Arsenal', 'Chelsea', '1X2', 'Away', 2, 'PENDING', 1764560000000);
old.close();

// Now load the new code against the old DB — migration runs on require.
process.env.DATABASE_PATH = DB_PATH;
process.env.PORT = String(PORT);
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';
const { db } = require('../src/db');
const app = require('../src/server');
const { issueToken } = require('../src/auth');

(async () => {
  const server = app.listen(PORT);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'bet_%' ORDER BY name").all().map((r) => r.name);
    const cols = db.prepare('PRAGMA table_info(bet_tickets)').all().map((r) => r.name);
    const selCols = db.prepare('PRAGMA table_info(bet_selections)').all().map((r) => r.name);
    const token = issueToken('mig-user-1');
    const res = await fetch(`http://localhost:${PORT}/api/bets/MIG001`, { headers: { Authorization: `Bearer ${token}` } });
    const json = await res.json();
    console.log(JSON.stringify({
      status: res.status,
      tables, ticketCols: cols, selectionCols: selCols,
      bet: json.data || null,
    }));
    const b = json.data;
    const ok = res.status === 200 && b && b.totalStake === 20 && b.totalOdds === 2.5
      && b.potentialWin === 50 && Array.isArray(b.selections) && b.selections.length === 2
      && b.selections[0].position === 0 && b.selections[1].position === 1
      && b.selections[0].pick === 'Home' && b.currency === 'GHS';
    process.exitCode = ok ? 0 : 1;
  } catch (e) {
    console.log(JSON.stringify({ error: String(e && e.message || e) }));
    process.exitCode = 1;
  } finally {
    server.close();
    for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(`${DB_PATH}${suffix}`); } catch {} }
  }
})();
