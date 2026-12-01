// SportyBet Core Services — entry point.
// Flow map (see README.md for the full diagram):
//   register -> wallet (0.00) -> deposit init (STK push) -> webhook confirm -> credit
//   -> bet / game wager (debit + lifeWager + tier check) -> win/settle/cashout (credit)
//   -> withdraw (lock + debit) -> payout webhook (SUCCESS, or FAILED + refund)
require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { db, atomic } = require('./db');
const {
  toMinor, toMajor, isMoney, normalizePhone, isEmail, splitAccountName, newId, newRef, ticketCode,
  nowMs, TIERS, tierForLifeWager, nextTier,
} = require('./utils');
const { hashPassword, checkPassword, issueToken, revokeToken, revokeAllForUser, authMiddleware } = require('./auth');
const { getWallet, walletView, applyWalletChange, addLifeWager, publicUser } = require('./ledger');
const { sendPrompt, confirmDeposit, settleWithdrawal, mockSettleWithdrawal, verifySignature, signPayload } = require('./gateway');
const { listFixtures } = require('./fixtures');

const PORT = Number(process.env.PORT || 3000);
const MIN_DEPOSIT = toMinor(process.env.MIN_DEPOSIT || 5);
const MAX_DEPOSIT = toMinor(process.env.MAX_DEPOSIT || 50000);
const MIN_WITHDRAWAL = toMinor(process.env.MIN_WITHDRAWAL || 10);
const MAX_WITHDRAWAL = toMinor(process.env.MAX_WITHDRAWAL || 50000);
const MIN_STAKE = toMinor(1);
const BIG_WIN = toMinor(process.env.BIG_WIN_THRESHOLD || 500);
const GAMES = ['aviator', 'sporty-jet', 'lucky-numbers', 'mines', 'roulette', 'spin'];
const CHANNELS = ['MTN_MOMO', 'VODAFONE_CASH', 'AIRTELTIGO_MONEY'];

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));

const ok = (res, data, status = 200) => res.status(status).json({ bizCode: 10000, data });
const fail = (res, status, bizCode, message) => res.status(status).json({ bizCode, message });

// ---------------------------------------------------------------- health
app.get('/health', (_req, res) => res.json({ bizCode: 10000, status: 'ok', time: nowMs() }));

// ---------------------------------------------------------------- 2.1 auth
// Signup / register — one handler, two routes:
//   POST /api/auth/register  (original) and POST /api/auth/signup (alias).
// New signup takes: accountName, email, password, number (phone).
//   { accountName: "Kofi Mensah", email: "kofi@example.com",
//     password: "secret123", number: "0549396154" }
// accountName is split into firstName/lastName ("Kofi" / "Mensah").
// Legacy shape still works: { phone, password, firstName, lastName, email? }.
function registerHandler(req, res) {
  const body = req.body || {};
  const phoneRaw = body.phone || body.number || body.mobile || body.phoneNumber || '';
  const accountName = body.accountName || body.name || body.fullName || null;
  let { firstName, lastName, email, birthday, password } = body;
  email = typeof email === 'string' ? email.trim().toLowerCase() : email;
  const parsed = normalizePhone(String(phoneRaw));
  if (!parsed) return fail(res, 400, 40001, 'Invalid Ghana mobile number — use 0XXXXXXXXX or +233XXXXXXXXX');
  if (!password || password.length < 6) return fail(res, 400, 40001, 'Password must be at least 6 characters');
  if (accountName) {
    if (typeof accountName !== 'string' || !accountName.trim()) {
      return fail(res, 400, 40001, 'accountName is required');
    }
    if (!isEmail(email)) return fail(res, 400, 40001, 'A valid email is required for signup');
    ({ firstName, lastName } = splitAccountName(accountName));
  } else {
    if (!firstName || !lastName) return fail(res, 400, 40001, 'accountName is required (or firstName and lastName)');
    if (email && !isEmail(email)) return fail(res, 400, 40001, 'email must be a valid email address');
  }
  if (birthday && !/^\d{8}$/.test(birthday)) return fail(res, 400, 40001, 'birthday must be YYYYMMDD');
  if (db.prepare('SELECT 1 FROM users WHERE phone_e164 = ?').get(parsed.e164)) {
    return fail(res, 409, 40901, 'Phone number already registered');
  }
  if (email && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    return fail(res, 409, 40901, 'Email already registered');
  }
  const user = atomic(() => {
    const id = newId();
    const now = nowMs();
    db.prepare(`INSERT INTO users (id, phone, phone_country_code, phone_e164, password_hash,
      first_name, last_name, email, birthday, create_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, parsed.national, parsed.countryCode, parsed.e164, hashPassword(password),
        firstName, lastName, email || null, birthday || null, now);
    // 1-to-1 wallet at 0.00, loyalty tier 0 — created with the account (spec 2.1).
    db.prepare('INSERT INTO wallets (id, user_id, currency, updated_at) VALUES (?, ?, ?, ?)')
      .run(newId(), id, 'GHS', now);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  });
  const token = issueToken(user.id);
  return ok(res, { token, user: publicUser(user), wallet: walletView(getWallet(user.id)) }, 201);
}
app.post('/api/auth/register', registerHandler);
app.post('/api/auth/signup', registerHandler);

// Login — POST /api/auth/login (alias: POST /api/auth/signin).
// Accepts phone/number OR email as the identifier, plus password:
//   { phone: "0549396154", password }  |  { number: "0549396154", password }
//   { email: "kofi@example.com", password }  |  { identifier: "<phone|email>", password }
function loginHandler(req, res) {
  const body = req.body || {};
  const { password } = body;
  const ident = body.identifier || body.email || body.phone || body.number || body.mobile || '';
  if (!ident || !password) return fail(res, 400, 40001, 'Phone/email and password are required');
  let user = null;
  if (typeof ident === 'string' && ident.includes('@')) {
    if (!isEmail(ident)) return fail(res, 400, 40001, 'Phone/email and password are required');
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(ident.trim().toLowerCase());
  } else {
    const parsed = normalizePhone(String(ident));
    if (!parsed) return fail(res, 400, 40001, 'Phone/email and password are required');
    user = db.prepare('SELECT * FROM users WHERE phone_e164 = ?').get(parsed.e164);
  }
  if (!user || !checkPassword(password, user.password_hash)) {
    return fail(res, 401, 40104, 'Wrong phone/email or password');
  }
  if (user.status !== 'ACTIVE') return fail(res, 403, 40301, `Account is ${user.status}`);
  db.prepare('UPDATE users SET last_login_time = ? WHERE id = ?').run(nowMs(), user.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  return ok(res, { token: issueToken(user.id), user: publicUser(fresh), wallet: walletView(getWallet(user.id)) });
}
app.post('/api/auth/login', loginHandler);
app.post('/api/auth/signin', loginHandler);

app.get('/api/user/me', authMiddleware, (req, res) => {
  return ok(res, { user: publicUser(req.user), wallet: walletView(getWallet(req.user.id)) });
});

// Update profile fields the User entity carries but no flow changed yet:
// theme (Light/Dark), names, avatar (common/avatar/<n>.png).
app.patch('/api/user/me', authMiddleware, (req, res) => {
  let { firstName, lastName, theme, avatar } = req.body || {};
  const accountName = req.body?.accountName || req.body?.name || null;
  if (accountName) {
    if (typeof accountName !== 'string' || !accountName.trim()) {
      return fail(res, 400, 40001, 'accountName must not be empty');
    }
    ({ firstName, lastName } = splitAccountName(accountName));
  }
  if (theme !== undefined && !['Light', 'Dark'].includes(theme)) {
    return fail(res, 400, 40001, 'theme must be Light or Dark');
  }
  if (avatar !== undefined && !/^common\/avatar\/\d+\.png$/.test(avatar)) {
    return fail(res, 400, 40001, 'avatar must be common/avatar/<n>.png');
  }
  if (firstName !== undefined && !firstName) return fail(res, 400, 40001, 'firstName must not be empty');
  if (lastName !== undefined && !lastName) return fail(res, 400, 40001, 'lastName must not be empty');
  db.prepare(`UPDATE users SET first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name),
    theme = COALESCE(?, theme), avatar = COALESCE(?, avatar) WHERE id = ?`)
    .run(firstName ?? null, lastName ?? null, theme ?? null, avatar ?? null, req.user.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  return ok(res, { user: publicUser(fresh) });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  revokeToken(req.jti);
  return ok(res, { loggedOut: true });
});

app.post('/api/auth/deactivate', authMiddleware, (req, res) => {
  atomic(() => {
    db.prepare("UPDATE users SET status = 'DEACTIVATED' WHERE id = ?").run(req.user.id);
    revokeAllForUser(req.user.id);
  });
  return ok(res, { deactivated: true });
});

// ---------------------------------------------------------------- 2.2 wallet
app.get('/api/wallet/balance', authMiddleware, (req, res) => {
  return ok(res, walletView(getWallet(req.user.id)));
});

app.get('/api/wallet/transactions', authMiddleware, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
  const rows = db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(req.user.id, limit);
  return ok(res, rows.map((t) => ({
    id: t.id, reference: t.reference, type: t.type, amount: toMajor(t.amount_minor),
    fee: toMajor(t.fee_minor), currency: t.currency, channel: t.channel,
    accountNumber: t.account_number, status: t.status,
    balanceBefore: toMajor(t.balance_before_minor), balanceAfter: toMajor(t.balance_after_minor),
    createdAt: t.created_at, completedAt: t.completed_at,
  })));
});

// ---------------------------------------------------------------- 2.3 deposits
app.post('/api/wallet/deposit/init', authMiddleware, (req, res) => {
  const { amount, channel = 'MTN_MOMO', accountNumber } = req.body || {};
  if (!isMoney(amount)) return fail(res, 400, 40001, 'amount must be a positive GHS value');
  const minor = toMinor(amount);
  if (minor < MIN_DEPOSIT || minor > MAX_DEPOSIT) {
    return fail(res, 400, 40003, `Deposit must be between GH₵${toMajor(MIN_DEPOSIT)} and GH₵${toMajor(MAX_DEPOSIT)}`);
  }
  if (!CHANNELS.includes(channel)) return fail(res, 400, 40001, `channel must be one of ${CHANNELS.join(', ')}`);
  const acct = accountNumber || req.user.phone_e164;
  const out = atomic(() => {
    const wallet = getWallet(req.user.id);
    const reference = newRef('DEP');
    const now = nowMs();
    db.prepare(`INSERT INTO transactions (id, reference, user_id, type, amount_minor, fee_minor,
      currency, channel, account_number, status, balance_before_minor, balance_after_minor, created_at)
      VALUES (?, ?, ?, 'DEPOSIT', ?, 0, 'GHS', ?, ?, 'PENDING', ?, ?, ?)`)
      .run(newId(), reference, req.user.id, minor, channel, acct, wallet.available_minor, wallet.available_minor, now);
    return { reference };
  });
  const prompt = sendPrompt({ phoneE164: acct, amountMinor: minor, channel, reference: out.reference });
  return ok(res, { reference: out.reference, amount: toMajor(minor), channel, accountNumber: acct, status: 'PENDING', promptSent: prompt.promptSent }, 201);
});

app.get('/api/wallet/deposit/:reference', authMiddleware, (req, res) => {
  const tx = db.prepare('SELECT * FROM transactions WHERE reference = ? AND user_id = ?')
    .get(req.params.reference, req.user.id);
  if (!tx) return fail(res, 404, 40401, 'Deposit not found');
  return ok(res, { reference: tx.reference, type: tx.type, amount: toMajor(tx.amount_minor), status: tx.status, channel: tx.channel, createdAt: tx.created_at, completedAt: tx.completed_at });
});

// Gateway webhook: POST /api/webhooks/momo  {reference, status:"SUCCESS", amount}
// Header: X-Gateway-Signature: t=<unix seconds>,v1=<hmac-sha256("<ts>.<raw body>")>
app.post('/api/webhooks/momo', (req, res) => {
  const sig = req.headers['x-gateway-signature'];
  const ts = sig ? String(sig).split(',')[0].replace('t=', '') : null;
  if (!verifySignature(req.rawBody || '', ts, sig)) {
    return fail(res, 401, 40105, 'Invalid gateway signature');
  }
  const { reference, status } = req.body || {};
  if (status === 'FAILED') {
    // A failed MoMo payment must not sit PENDING forever.
    const tx = db.prepare('SELECT * FROM transactions WHERE reference = ?').get(reference);
    if (!tx) return fail(res, 404, 40401, 'Unknown deposit reference');
    if (tx.status === 'PENDING') {
      db.prepare('UPDATE transactions SET status = ?, completed_at = ? WHERE id = ?')
        .run('FAILED', nowMs(), tx.id);
    }
    return ok(res, { reference, status: 'FAILED' });
  }
  if (status !== 'SUCCESS') return fail(res, 400, 40004, 'status must be SUCCESS or FAILED');
  try {
    const out = confirmDeposit(reference);
    return ok(res, { reference, status: 'SUCCESS', alreadyConfirmed: out.already });
  } catch (e) {
    return fail(res, e.code || 400, 40004, e.message);
  }
});

// Dev-only helper: simulate a confirmed gateway payment without a real provider.
// Disabled when NODE_ENV=production. The webhook above remains the real path.
app.post('/api/dev/deposit-confirm', (req, res) => {
  if (process.env.NODE_ENV === 'production') return fail(res, 403, 40302, 'Dev helper disabled in production');
  try {
    const out = confirmDeposit(req.body?.reference);
    return ok(res, { reference: req.body?.reference, status: 'SUCCESS', alreadyConfirmed: out.already });
  } catch (e) {
    return fail(res, e.code || 400, 40004, e.message);
  }
});

// ---------------------------------------------------------------- 2.4 withdrawals
app.post('/api/wallet/withdraw', authMiddleware, (req, res) => {
  const { amount, channel = 'MTN_MOMO', accountNumber, forceFail } = req.body || {};
  if (!isMoney(amount)) return fail(res, 400, 40001, 'amount must be a positive GHS value');
  const minor = toMinor(amount);
  if (minor < MIN_WITHDRAWAL || minor > MAX_WITHDRAWAL) {
    return fail(res, 400, 40003, `Withdrawal must be between GH₵${toMajor(MIN_WITHDRAWAL)} and GH₵${toMajor(MAX_WITHDRAWAL)}`);
  }
  if (!CHANNELS.includes(channel)) return fail(res, 400, 40001, `channel must be one of ${CHANNELS.join(', ')}`);
  const wallet = getWallet(req.user.id);
  if (wallet.withdrawable_minor < minor) {
    return fail(res, 400, 40002, `Withdrawable balance GH₵${toMajor(wallet.withdrawable_minor)} is less than GH₵${toMajor(minor)}`);
  }
  // Immediately lock + debit (spec 2.4 step 1) so it can't be re-wagered.
  const out = atomic(() => applyWalletChange({
    userId: req.user.id, type: 'WITHDRAWAL', deltaMinor: -minor, channel,
    accountNumber: accountNumber || req.user.phone_e164, status: 'PROCESSING',
  }));
  mockSettleWithdrawal(out.reference, !!forceFail);
  return ok(res, { reference: out.reference, amount: toMajor(minor), channel, status: 'PROCESSING', balanceAfter: toMajor(out.after) }, 201);
});

// Payout provider webhook: {reference, status:"SUCCESS"|"FAILED"} + same signature.
app.post('/api/webhooks/momo-payout', (req, res) => {
  const sig = req.headers['x-gateway-signature'];
  const ts = sig ? String(sig).split(',')[0].replace('t=', '') : null;
  if (!verifySignature(req.rawBody || '', ts, sig)) {
    return fail(res, 401, 40105, 'Invalid gateway signature');
  }
  const { reference, status } = req.body || {};
  if (!['SUCCESS', 'FAILED'].includes(status)) return fail(res, 400, 40004, 'status must be SUCCESS or FAILED');
  try {
    const out = settleWithdrawal(reference, status === 'SUCCESS');
    return ok(res, { reference, status: out.tx.status, refunded: !!out.refunded });
  } catch (e) {
    return fail(res, e.code || 400, 40004, e.message);
  }
});

// ---------------------------------------------------------------- fixtures
// Demo fixtures (src/fixtures.js) so the sportsbook has real matches to bet
// on without a live odds feed. Labelled demo in every response.
app.get('/api/sports/fixtures', authMiddleware, (req, res) => {
  return ok(res, { demo: true, fixtures: listFixtures() });
});
app.get('/api/sports/fixtures/:eventId', authMiddleware, (req, res) => {
  const f = listFixtures().find((x) => x.eventId === req.params.eventId);
  if (!f) return fail(res, 404, 40401, 'Fixture not found');
  return ok(res, { demo: true, fixture: f });
});

// ------------------------------------------------- 2.5 sports bets (doc §2.5 is
// blank in the design file, so this fills it from the §1.4 entities: place ->
// debit + lock odds -> cashout or settle. See README for the exact rules.)
function accumulatorBonus(stakeMinor, odds, legs) {
  if (legs < 3) return 0;
  const base = stakeMinor * odds;
  return Math.round(base * (legs >= 5 ? 0.10 : 0.05));
}

// All n-sized combinations of an array (SYSTEM bet maths).
function combinations(arr, n) {
  if (n === 0) return [[]];
  if (arr.length < n) return [];
  const [head, ...rest] = arr;
  return [...combinations(rest, n - 1).map((c) => [head, ...c]), ...combinations(rest, n)];
}
// SYSTEM potential: stake split evenly over C(legs, n) combos; each combo
// pays (stake/combos) x product of its odds.
function systemPotential(stakeMinor, oddsList, n) {
  const combos = combinations(oddsList, n);
  const perCombo = stakeMinor / combos.length;
  return { combos: combos.length, potential: Math.round(combos.reduce((sum, c) => sum + perCombo * c.reduce((a, o) => a * o, 1), 0)) };
}

app.post('/api/bets', authMiddleware, (req, res) => {
  const { betType, stake, selections, systemSize } = req.body || {};
  if (!isMoney(stake)) return fail(res, 400, 40001, 'stake must be a positive GHS value');
  if (!Array.isArray(selections) || selections.length === 0) {
    return fail(res, 400, 40001, 'At least one selection is required');
  }
  for (const s of selections) {
    if (!s.eventId || !s.homeTeam || !s.awayTeam || !s.marketId
      || !Number.isFinite(Number(s.odds)) || Number(s.odds) <= 1 || !s.matchStartTime) {
      return fail(res, 400, 40001, 'Each selection needs eventId, homeTeam, awayTeam, marketId, odds > 1, matchStartTime');
    }
    if (s.selectionType !== undefined && s.selectionType !== null && !SELECTION_TYPES.includes(s.selectionType)) {
      return fail(res, 400, 40001, `selectionType must be one of ${SELECTION_TYPES.join(', ')}`);
    }
  }
  const type = betType || (selections.length === 1 ? 'SINGLE' : 'MULTIPLE');
  if (type === 'SINGLE' && selections.length !== 1) return fail(res, 400, 40001, 'SINGLE needs exactly 1 selection');
  if (type === 'MULTIPLE' && selections.length < 2) return fail(res, 400, 40001, 'MULTIPLE needs at least 2 selections');
  if (!['SINGLE', 'MULTIPLE', 'SYSTEM'].includes(type)) return fail(res, 400, 40001, 'betType must be SINGLE, MULTIPLE or SYSTEM');
  let sysN = null;
  if (type === 'SYSTEM') {
    if (selections.length < 3) return fail(res, 400, 40001, 'SYSTEM needs at least 3 selections');
    sysN = Number(systemSize);
    if (!Number.isInteger(sysN) || sysN < 2 || sysN > selections.length - 1) {
      return fail(res, 400, 40001, `SYSTEM needs systemSize from 2 to ${selections.length - 1} (e.g. 2 of ${selections.length})`);
    }
  }
  const stakeMinor = toMinor(stake);
  if (stakeMinor < MIN_STAKE) return fail(res, 400, 40003, `Minimum stake is GH₵${toMajor(MIN_STAKE)}`);
  const wallet = getWallet(req.user.id);
  if (wallet.available_minor < stakeMinor) return fail(res, 400, 40002, 'Insufficient balance for this stake');
  const oddsList = selections.map((s) => Number(s.odds));
  let odds, bonus, potential, sysInfo = null;
  if (type === 'SYSTEM') {
    sysInfo = systemPotential(stakeMinor, oddsList, sysN);
    odds = Number((sysInfo.potential / stakeMinor).toFixed(2)); // effective odds
    bonus = 0; // no accumulator bonus on system bets — the stake is already split
    potential = sysInfo.potential;
  } else {
    odds = oddsList.reduce((acc, o) => acc * o, 1);
    bonus = accumulatorBonus(stakeMinor, odds, selections.length);
    potential = Math.round(stakeMinor * odds) + bonus;
  }
  const cashout = Math.round(potential * 0.7);
  const placed = atomic(() => {
    applyWalletChange({ userId: req.user.id, type: 'BET_STAKE', deltaMinor: -stakeMinor, channel: 'INTERNAL', status: 'SUCCESS', meta: { ticketPending: true } });
    const id = newId();
    const code = ticketCode();
    const now = nowMs();
    db.prepare(`INSERT INTO bet_tickets (id, ticket_code, user_id, bet_type, total_stake_pesewas,
      total_odds, accumulator_bonus_pesewas, potential_win_pesewas, can_cashout, cashout_value_pesewas, system_size, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
      .run(id, code, req.user.id, type, stakeMinor, odds, bonus, potential, cashout, sysN, now, now);
    const ins = db.prepare(`INSERT INTO bet_selections (id, bet_id, position, event_id, home_team,
      away_team, market_id, selection_type, pick, outcome, odds, match_start_time,
      final_score, match_tracker, settled_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    selections.forEach((s, i) => ins.run(newId(), id, i, s.eventId, s.homeTeam, s.awayTeam,
      s.marketId, s.selectionType || null, s.pick !== undefined ? s.pick : (s.outcome || ''),
      s.outcome || '', Number(s.odds), Number(s.matchStartTime),
      s.finalScore || null, s.matchTracker ? 1 : 0, s.settledMessage || null, now, now));
    const loyalty = addLifeWager(req.user.id, stakeMinor);
    return { id, code, loyalty };
  });
  return ok(res, {
    ticketCode: placed.code, betId: placed.id, betType: type,
    totalStake: toMajor(stakeMinor), totalOdds: Number(odds.toFixed(2)),
    accumulatorBonus: toMajor(bonus), potentialWin: toMajor(potential),
    canCashout: true, cashoutValue: toMajor(cashout), status: 'OPEN', loyalty: placed.loyalty,
    ...(sysInfo ? { systemSize: sysN, combinations: sysInfo.combos } : {}),
  }, 201);
});

// ---------------------------------------------------------------- bet tickets
// v1.2.0 storage (BET_TICKET_STORAGE_SCHEMA.md): tables bet_tickets /
// bet_selections, pesewas integers, epoch-ms timestamps. Enums enforced here
// (SQLite has no enum type). REFUNDED is terminal: a REFUNDED ticket can never
// move to another status, and a REFUNDED selection must not flip either.
const BET_TYPES = ['SINGLE', 'MULTIPLE', 'SYSTEM'];
const TICKET_STATUSES = ['OPEN', 'WON', 'LOST', 'CASHED_OUT', 'VOID', 'REFUNDED', 'CANCELLED'];
const TERMINAL_TICKET_STATUSES = ['WON', 'LOST', 'CASHED_OUT', 'VOID', 'REFUNDED', 'CANCELLED'];
const SELECTION_STATUSES = ['PENDING', 'WON', 'LOST', 'VOID', 'REFUNDED'];
const SELECTION_TYPES = ['CORRECT_SCORE', 'OVER_UNDER', 'STRAIGHT', 'DOUBLE_CHANCE'];

// Payout for a stored ticket status (spec §8). CASHED_OUT = persisted cashout.
function payoutForStatus(status, ticket) {
  if (status === 'WON') return ticket.potential_win_pesewas;
  if (status === 'VOID' || status === 'REFUNDED' || status === 'CANCELLED') return ticket.total_stake_pesewas;
  if (status === 'CASHED_OUT') return ticket.cashout_value_pesewas;
  return 0; // OPEN, LOST
}

// Validate one editor/manual selection. Placed bets (POST /api/bets) use their
// own stricter rule (odds > 1, outcome optional); this is for manual + PUT.
function validateEditorSelection(s) {
  if (!s || typeof s !== 'object') return 'Each selection must be an object';
  if (!s.eventId || !s.homeTeam || !s.awayTeam || !s.marketId) {
    return 'Each selection needs eventId, homeTeam, awayTeam, marketId';
  }
  if (!Number.isFinite(Number(s.matchStartTime))) return 'Each selection needs matchStartTime';
  if (!Number.isFinite(Number(s.odds)) || Number(s.odds) <= 0) return 'Each selection needs odds > 0';
  if (!s.selectionType || !SELECTION_TYPES.includes(s.selectionType)) {
    return `Each selection needs selectionType, one of ${SELECTION_TYPES.join(', ')}`;
  }
  if (s.status !== undefined && !SELECTION_STATUSES.includes(s.status)) {
    return `Selection status must be one of ${SELECTION_STATUSES.join(', ')}`;
  }
  return null;
}
function insertSelection(ticketId, s, position, now) {
  db.prepare(`INSERT INTO bet_selections (id, bet_id, position, event_id, home_team,
    away_team, market_id, selection_type, pick, outcome, odds, status,
    match_start_time, final_score, match_tracker, settled_message, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newId(), ticketId, position, s.eventId, s.homeTeam, s.awayTeam, s.marketId,
      s.selectionType || null, s.pick !== undefined ? s.pick : null, s.outcome || '',
      Number(s.odds), s.status || 'PENDING', Number(s.matchStartTime),
      s.finalScore || null, s.matchTracker ? 1 : 0, s.settledMessage || null, now, now);
}
// totalOdds / potentialWin from a selection list (spec §8): a VOID or REFUNDED
// leg counts as 1.0; an empty list means totalOdds 0 (spec §3).
function aggregatesFor(stakePesewas, bonusPesewas, selections) {
  if (!selections || selections.length === 0) return { totalOdds: 0, potentialWin: bonusPesewas };
  const totalOdds = selections.reduce((acc, s) => acc * ((s.status === 'VOID' || s.status === 'REFUNDED') ? 1 : Number(s.odds)), 1);
  return { totalOdds: Number(totalOdds.toFixed(4)), potentialWin: Math.round(stakePesewas * totalOdds) + bonusPesewas };
}

function betView(order) {
  const legs = db.prepare('SELECT * FROM bet_selections WHERE bet_id = ? ORDER BY position ASC').all(order.id);
  return {
    betId: order.id, ticketCode: order.ticket_code, betType: order.bet_type,
    systemSize: order.system_size || null,
    totalStake: toMajor(order.total_stake_pesewas), totalOdds: order.total_odds,
    accumulatorBonus: toMajor(order.accumulator_bonus_pesewas),
    potentialWin: toMajor(order.potential_win_pesewas),
    actualPayout: toMajor(order.actual_payout_pesewas), status: order.status,
    currency: order.currency || 'GHS',
    canCashout: !!order.can_cashout, cashoutValue: toMajor(order.cashout_value_pesewas),
    createdAt: order.created_at, settledAt: order.settled_at,
    selections: legs.map((s) => ({
      id: s.id, position: s.position, eventId: s.event_id, homeTeam: s.home_team, awayTeam: s.away_team,
      marketId: s.market_id, selectionType: s.selection_type || null,
      pick: s.pick !== null && s.pick !== undefined ? s.pick : null,
      outcome: s.outcome || '', odds: s.odds, status: s.status,
      finalScore: s.final_score || null, matchTracker: !!s.match_tracker,
      settledMessage: s.settled_message || null,
      matchStartTime: s.match_start_time,
    })),
  };
}
function getTicket(ticketCode, userId) {
  return db.prepare('SELECT * FROM bet_tickets WHERE ticket_code = ? AND user_id = ?').get(ticketCode, userId);
}
app.get('/api/bets', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT * FROM bet_tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  return ok(res, rows.map(betView));
});
app.get('/api/bets/:ticketCode', authMiddleware, (req, res) => {
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  return ok(res, betView(order));
});
app.post('/api/bets/:ticketCode/cashout', authMiddleware, (req, res) => {
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  if (order.status === 'REFUNDED') return fail(res, 409, 40902, 'A REFUNDED ticket cannot be cashed out');
  if (order.status !== 'OPEN' || !order.can_cashout) return fail(res, 409, 40902, 'This bet cannot be cashed out');
  const out = atomic(() => {
    applyWalletChange({ userId: req.user.id, type: 'BET_PAYOUT', deltaMinor: order.cashout_value_pesewas, channel: 'INTERNAL', status: 'SUCCESS', meta: { ticketCode: order.ticket_code, cashout: true } });
    db.prepare("UPDATE bet_tickets SET status='CASHED_OUT', actual_payout_pesewas=?, can_cashout=0, settled_at=?, updated_at=? WHERE id=?")
      .run(order.cashout_value_pesewas, nowMs(), nowMs(), order.id);
    db.prepare("UPDATE bet_selections SET status='VOID' WHERE bet_id=? AND status='PENDING'").run(order.id);
    return db.prepare('SELECT * FROM bet_tickets WHERE id = ?').get(order.id);
  });
  return ok(res, betView(out));
});
// Settle a bet (called by the results feed / admin in production; exposed here
// so the flow is testable end to end). result: WON | LOST | VOID | REFUNDED | CANCELLED.
// Payout per spec §8: WON = potentialWin, LOST = 0, VOID/REFUNDED/CANCELLED =
// full stake refund (REFUND ledger row). CASHED_OUT is not a settle result.
app.post('/api/bets/:ticketCode/settle', authMiddleware, (req, res) => {
  const { result, legResults } = req.body || {};
  if (!['WON', 'LOST', 'VOID', 'REFUNDED', 'CANCELLED'].includes(result)) {
    return fail(res, 400, 40001, 'result must be WON, LOST, VOID, REFUNDED or CANCELLED');
  }
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  if (order.status === 'REFUNDED') return fail(res, 409, 40902, 'A REFUNDED ticket is terminal and cannot be settled');
  if (order.status !== 'OPEN') return fail(res, 409, 40902, `Bet is already ${order.status}`);
  // SYSTEM: payout comes from the winning combinations, not the headline result.
  let payout, finalStatus = result;
  if (order.bet_type === 'SYSTEM' && (result === 'WON' || result === 'LOST')) {
    const legs = db.prepare('SELECT * FROM bet_selections WHERE bet_id = ? ORDER BY position ASC').all(order.id);
    const legWon = legs.map((leg, i) => (legResults && legResults[i]) ? legResults[i] === 'WON' : result === 'WON');
    const combos = combinations(legs.map((l, i) => ({ odds: l.odds, won: legWon[i] })), order.system_size);
    const perCombo = order.total_stake_pesewas / combos.length;
    payout = Math.round(combos.reduce((sum, c) => {
      if (!c.every((x) => x.won)) return sum;
      return sum + perCombo * c.reduce((a, x) => a * x.odds, 1);
    }, 0));
    finalStatus = payout > 0 ? 'WON' : 'LOST';
  } else {
    payout = payoutForStatus(result, order);
  }
  const out = atomic(() => {
    if (payout > 0) {
      applyWalletChange({ userId: req.user.id, type: finalStatus === 'WON' ? 'BET_PAYOUT' : 'REFUND', deltaMinor: payout, channel: 'INTERNAL', status: 'SUCCESS', meta: { ticketCode: order.ticket_code, result } });
    }
    const now = nowMs();
    db.prepare('UPDATE bet_tickets SET status=?, actual_payout_pesewas=?, can_cashout=0, settled_at=?, updated_at=? WHERE id=?')
      .run(finalStatus, payout, now, now, order.id);
    const legs = db.prepare('SELECT * FROM bet_selections WHERE bet_id = ? ORDER BY position ASC').all(order.id);
    const upd = db.prepare('UPDATE bet_selections SET status=? WHERE id=?');
    legs.forEach((leg, i) => upd.run((legResults && legResults[i]) || result, leg.id));
    return db.prepare('SELECT * FROM bet_tickets WHERE id = ?').get(order.id);
  });
  return ok(res, betView(out));
});

// ---------------------------------------------------------------- manual tickets
// POST /api/bets/manual — save a manual history ticket (spec §7). No wallet
// debit/credit: this is history import, the money already moved elsewhere.
app.post('/api/bets/manual', authMiddleware, (req, res) => {
  const body = req.body || {};
  const { ticketCode: code, betType, status, totalStake, totalOdds, potentialWin, actualPayout,
    accumulatorBonus, systemSize, createdAt, settledAt, selections } = body;
  if (!code || !/^[A-Z0-9]{6}$/.test(code)) return fail(res, 400, 40001, 'ticketCode must be 6 uppercase letters/digits, e.g. 482913');
  const type = betType || 'MULTIPLE';
  if (!BET_TYPES.includes(type)) return fail(res, 400, 40001, 'betType must be SINGLE, MULTIPLE or SYSTEM');
  const ticketStatus = status || 'OPEN';
  if (!TICKET_STATUSES.includes(ticketStatus)) return fail(res, 400, 40001, `status must be one of ${TICKET_STATUSES.join(', ')}`);
  if (!isMoney(totalStake)) return fail(res, 400, 40001, 'totalStake must be a positive GHS value');
  const stakeMinor = toMinor(totalStake);
  const bonusMinor = accumulatorBonus === undefined ? 0 : toMinor(accumulatorBonus);
  if (bonusMinor === null || bonusMinor < 0) return fail(res, 400, 40001, 'accumulatorBonus must be 0 or more');
  const sels = selections === undefined ? [] : selections;
  if (!Array.isArray(sels)) return fail(res, 400, 40001, 'selections must be an array');
  for (const s of sels) {
    const err = validateEditorSelection(s);
    if (err) return fail(res, 400, 40001, err);
  }
  let sysN = null;
  if (type === 'SYSTEM') {
    sysN = Number(systemSize);
    if (!Number.isInteger(sysN) || sysN < 2) return fail(res, 400, 40001, 'SYSTEM tickets need systemSize of at least 2');
    if (sels.length > 0 && sysN > sels.length - 1) return fail(res, 400, 40001, `SYSTEM needs systemSize from 2 to ${sels.length - 1}`);
  }
  const now = nowMs();
  const created = createdAt === undefined ? now : Number(createdAt);
  if (!Number.isFinite(created) || created <= 0) return fail(res, 400, 40001, 'createdAt must be epoch milliseconds');
  // totalOdds: supplied, else computed from the selections (spec §8).
  const odds = totalOdds === undefined
    ? aggregatesFor(stakeMinor, bonusMinor, sels.map((s) => ({ odds: Number(s.odds), status: s.status || 'PENDING' }))).totalOdds
    : Number(totalOdds);
  if (!Number.isFinite(odds) || odds < 0) return fail(res, 400, 40001, 'totalOdds must be 0 or more');
  const potentialMinor = potentialWin === undefined
    ? Math.round(stakeMinor * odds) + bonusMinor : toMinor(potentialWin);
  if (potentialMinor === null || potentialMinor < 0) return fail(res, 400, 40001, 'potentialWin must be 0 or more');
  let payoutMinor;
  if (actualPayout === undefined) {
    payoutMinor = payoutForStatus(ticketStatus, { potential_win_pesewas: potentialMinor, total_stake_pesewas: stakeMinor, cashout_value_pesewas: 0 });
  } else {
    payoutMinor = toMinor(actualPayout);
    if (payoutMinor === null || payoutMinor < 0) return fail(res, 400, 40001, 'actualPayout must be 0 or more');
  }
  const isTerminal = TERMINAL_TICKET_STATUSES.includes(ticketStatus);
  const settled = settledAt === undefined ? (isTerminal ? created : null) : Number(settledAt);
  if (settled !== null && (!Number.isFinite(settled) || settled <= 0)) return fail(res, 400, 40001, 'settledAt must be epoch milliseconds');
  if (db.prepare('SELECT 1 FROM bet_tickets WHERE ticket_code = ?').get(code)) {
    return fail(res, 409, 40901, 'ticketCode already exists');
  }
  const created_ticket = atomic(() => {
    const id = newId();
    db.prepare(`INSERT INTO bet_tickets (id, ticket_code, user_id, bet_type, system_size, status,
      currency, total_stake_pesewas, total_odds, accumulator_bonus_pesewas, potential_win_pesewas,
      actual_payout_pesewas, can_cashout, cashout_value_pesewas, created_at, settled_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'GHS', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`)
      .run(id, code, req.user.id, type, sysN, ticketStatus, stakeMinor, odds, bonusMinor,
        potentialMinor, payoutMinor, created, settled, now);
    sels.forEach((s, i) => insertSelection(id, s, i, now));
    return db.prepare('SELECT * FROM bet_tickets WHERE id = ?').get(id);
  });
  return ok(res, betView(created_ticket), 201);
});

// PUT /api/bets/:ticketCode/selections — replace the ticket's selections
// (spec §7): delete existing rows, insert the supplied list renumbered
// position 0... Ticket and selection results are independent: this never
// changes the ticket status, and never recalculates actualPayout. totalOdds
// and potentialWin are recalculated from the new legs (spec §8; VOID or
// REFUNDED leg counts as 1.0). A REFUNDED leg must not flip to another
// status — that is a 409 (there is no correction flow).
app.put('/api/bets/:ticketCode/selections', authMiddleware, (req, res) => {
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  const sels = (req.body || {}).selections;
  if (!Array.isArray(sels)) return fail(res, 400, 40001, 'selections must be an array');
  for (const s of sels) {
    const err = validateEditorSelection(s);
    if (err) return fail(res, 400, 40001, err);
  }
  const oldLegs = db.prepare('SELECT * FROM bet_selections WHERE bet_id = ? ORDER BY position ASC').all(order.id);
  for (const oldLeg of oldLegs) {
    if (oldLeg.status !== 'REFUNDED') continue;
    // Match the same leg by its snapshot identity (eventId): a reorder or a
    // new leg at the same position is not a flip of this leg.
    const same = sels.find((s) => s.eventId === oldLeg.event_id);
    if (same && same.status && same.status !== 'REFUNDED') {
      return fail(res, 409, 40902, 'A REFUNDED selection cannot be changed to another status without an explicit correction');
    }
    if (!same) {
      // Dropping a REFUNDED leg outright would also lose its settled result.
      return fail(res, 409, 40902, 'A REFUNDED selection cannot be removed without an explicit correction');
    }
  }
  const out = atomic(() => {
    const now = nowMs();
    db.prepare('DELETE FROM bet_selections WHERE bet_id = ?').run(order.id);
    sels.forEach((s, i) => insertSelection(order.id, s, i, now));
    const agg = aggregatesFor(order.total_stake_pesewas, order.accumulator_bonus_pesewas,
      sels.map((s) => ({ odds: Number(s.odds), status: s.status || 'PENDING' })));
    db.prepare('UPDATE bet_tickets SET total_odds=?, potential_win_pesewas=?, updated_at=? WHERE id=?')
      .run(agg.totalOdds, agg.potentialWin, now, order.id);
    return db.prepare('SELECT * FROM bet_tickets WHERE id = ?').get(order.id);
  });
  return ok(res, betView(out));
});

// POST /api/bets/:ticketCode/status — authoritative status set for a ticket
// (for manual/history tickets). Sets status + settled_at for terminal
// statuses and actualPayout per spec §8. NO wallet movement. REFUNDED is
// terminal (REFUNDED -> anything else = 409); any terminal status -> OPEN =
// 409; CASHED_OUT is only reachable via the cashout endpoint (409 here).
app.post('/api/bets/:ticketCode/status', authMiddleware, (req, res) => {
  const { status, settledAt } = req.body || {};
  if (!status || !TICKET_STATUSES.includes(status)) {
    return fail(res, 400, 40001, `status must be one of ${TICKET_STATUSES.join(', ')}`);
  }
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  if (status === 'CASHED_OUT') return fail(res, 409, 40902, 'CASHED_OUT is only set via the cashout endpoint');
  if (order.status === status) return ok(res, betView(order));
  if (order.status === 'REFUNDED') return fail(res, 409, 40902, 'A REFUNDED ticket is terminal and cannot change status');
  if (TERMINAL_TICKET_STATUSES.includes(order.status) && status === 'OPEN') {
    return fail(res, 409, 40902, `A ${order.status} ticket cannot return to OPEN`);
  }
  const isTerminal = TERMINAL_TICKET_STATUSES.includes(status);
  const settled = isTerminal ? (settledAt === undefined ? nowMs() : Number(settledAt)) : null;
  if (settled !== null && (!Number.isFinite(settled) || settled <= 0)) return fail(res, 400, 40001, 'settledAt must be epoch milliseconds');
  const payout = payoutForStatus(status, order);
  const out = atomic(() => {
    const now = nowMs();
    db.prepare(`UPDATE bet_tickets SET status=?, actual_payout_pesewas=?,
      can_cashout=?, settled_at=?, updated_at=? WHERE id=?`)
      .run(status, payout, isTerminal ? 0 : order.can_cashout, settled, now, order.id);
    return db.prepare('SELECT * FROM bet_tickets WHERE id = ?').get(order.id);
  });
  return ok(res, betView(out));
});

// DELETE /api/bets/:ticketCode — delete the caller's ticket; selections
// cascade-delete via the FK (ON DELETE CASCADE).
app.delete('/api/bets/:ticketCode', authMiddleware, (req, res) => {
  const order = getTicket(req.params.ticketCode, req.user.id);
  if (!order) return fail(res, 404, 40401, 'Bet not found');
  atomic(() => {
    db.prepare('DELETE FROM bet_tickets WHERE id = ?').run(order.id);
  });
  return ok(res, { deleted: true });
});

// ---------------------------------------------------------------- 2.6 games
app.get('/api/games/balance', authMiddleware, (req, res) => {
  return ok(res, walletView(getWallet(req.user.id)));
});
app.post('/api/games/:gameId/wager', authMiddleware, (req, res) => {
  const gameId = req.params.gameId;
  if (!GAMES.includes(gameId)) return fail(res, 400, 40001, `gameId must be one of ${GAMES.join(', ')}`);
  const { amount } = req.body || {};
  if (!isMoney(amount)) return fail(res, 400, 40001, 'amount must be a positive GHS value');
  const minor = toMinor(amount);
  if (minor < MIN_STAKE) return fail(res, 400, 40003, `Minimum wager is GH₵${toMajor(MIN_STAKE)}`);
  const wallet = getWallet(req.user.id);
  if (wallet.available_minor < minor) return fail(res, 400, 40002, 'Insufficient balance for this wager');
  const round = atomic(() => {
    applyWalletChange({ userId: req.user.id, type: 'GAME_WAGER', deltaMinor: -minor, channel: 'INTERNAL', status: 'SUCCESS', meta: { gameId } });
    const id = newId();
    const seed = crypto.createHash('sha256').update(`${id}:${crypto.randomBytes(16).toString('hex')}`).digest('hex');
    db.prepare(`INSERT INTO game_rounds (id, game_id, user_id, wager_minor, provably_fair_seed, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, gameId, req.user.id, minor, seed, nowMs());
    const loyalty = addLifeWager(req.user.id, minor);
    return { id, seed, loyalty };
  });
  return ok(res, { roundId: round.id, gameId, wagerAmount: toMajor(minor), status: 'IN_PROGRESS', provablyFairSeed: round.seed, loyalty: round.loyalty }, 201);
});
function settleRound(req, res, mode) {
  const round = db.prepare('SELECT * FROM game_rounds WHERE id = ? AND user_id = ?').get(req.params.roundId, req.user.id);
  if (!round) return fail(res, 404, 40401, 'Round not found');
  if (round.status !== 'IN_PROGRESS') return fail(res, 409, 40902, `Round is already ${round.status}`);
  let multiplier = 0;
  if (mode === 'cashout') {
    multiplier = Number(req.body?.multiplier);
    if (!Number.isFinite(multiplier) || multiplier < 1) return fail(res, 400, 40001, 'multiplier must be 1 or more');
  }
  const payout = mode === 'cashout' ? Math.round(round.wager_minor * multiplier) : 0;
  const out = atomic(() => {
    if (payout > 0) {
      applyWalletChange({ userId: req.user.id, type: 'GAME_WIN', deltaMinor: payout, channel: 'INTERNAL', status: 'SUCCESS', meta: { gameId: round.game_id, roundId: round.id, multiplier } });
    }
    db.prepare(`UPDATE game_rounds SET multiplier=?, payout_minor=?, net_minor=?, is_win=?, status='SETTLED', settled_at=? WHERE id=?`)
      .run(multiplier || 0, payout, payout - round.wager_minor, payout > 0 ? 1 : 0, nowMs(), round.id);
    if (payout >= BIG_WIN) {
      db.prepare('INSERT INTO game_notifications (id, user_id, game_id, payout_minor, multiplier, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(newId(), req.user.id, round.game_id, payout, multiplier, nowMs());
    }
    return db.prepare('SELECT * FROM game_rounds WHERE id = ?').get(round.id);
  });
  return ok(res, {
    roundId: out.id, gameId: out.game_id, wagerAmount: toMajor(out.wager_minor),
    multiplier: out.multiplier, payoutAmount: toMajor(out.payout_minor),
    netResult: toMajor(out.net_minor), isWin: !!out.is_win, status: out.status,
  });
}
app.post('/api/games/rounds/:roundId/cashout', authMiddleware, (req, res) => settleRound(req, res, 'cashout'));
app.post('/api/games/rounds/:roundId/crash', authMiddleware, (req, res) => settleRound(req, res, 'crash'));
app.get('/api/games/rounds', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT * FROM game_rounds WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  return ok(res, rows.map((r) => ({
    roundId: r.id, gameId: r.game_id, wagerAmount: toMajor(r.wager_minor), multiplier: r.multiplier,
    payoutAmount: toMajor(r.payout_minor), netResult: r.net_minor == null ? null : toMajor(r.net_minor),
    isWin: r.is_win == null ? null : !!r.is_win, status: r.status, provablyFairSeed: r.provably_fair_seed,
    createdAt: r.created_at, settledAt: r.settled_at,
  })));
});
app.get('/api/games/notifications', authMiddleware, (req, res) => {
  const rows = db.prepare(`SELECT n.*, u.first_name FROM game_notifications n
    JOIN users u ON u.id = n.user_id ORDER BY n.created_at DESC LIMIT 20`).all();
  return ok(res, rows.map((n) => ({
    gameId: n.game_id, payoutAmount: toMajor(n.payout_minor), multiplier: n.multiplier,
    winner: n.first_name, createdAt: n.created_at,
  })));
});

// ---------------------------------------------------------------- 2.7 loyalty
app.get('/api/loyalty', authMiddleware, (req, res) => {
  const u = req.user;
  const current = tierForLifeWager(u.loyalty_life_wager_minor);
  const next = nextTier(current.tier);
  return ok(res, {
    currentTier: current.tier, tierName: current.name,
    historyHighestTier: u.loyalty_history_highest_tier,
    lifeWager: toMajor(u.loyalty_life_wager_minor),
    nextTier: next ? {
      tier: next.tier, name: next.name,
      threshold: toMajor(next.minLifeWagerMinor),
      remaining: toMajor(next.minLifeWagerMinor - u.loyalty_life_wager_minor),
    } : null,
    thresholds: TIERS.map((t) => ({ tier: t.tier, name: t.name, threshold: toMajor(t.minLifeWagerMinor) })),
    avatarFrameUnlocked: !!u.avatar_frame_applied,
  });
});

// ---------------------------------------------------------------- errors
app.use((_req, res) => fail(res, 404, 40400, 'Route not found'));
app.use((err, _req, res, _next) => {
  console.error(err);
  return fail(res, err.code || 500, 50000, err.message || 'Internal error');
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`SportyBet backend on http://localhost:${PORT}`));
}
module.exports = app;
