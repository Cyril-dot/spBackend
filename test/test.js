// End-to-end flow test. No test framework — plain node + fetch.
// Run: npm test        (starts the server on :3123 with a throwaway DB)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

process.env.PORT = '3123';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';
process.env.DATABASE_PATH = path.join(__dirname, 'test.db');
process.env.MOCK_AUTO_SETTLE = 'true';
try { fs.unlinkSync(process.env.DATABASE_PATH); } catch {}
try { fs.unlinkSync(`${process.env.DATABASE_PATH}-wal`); } catch {}
try { fs.unlinkSync(`${process.env.DATABASE_PATH}-shm`); } catch {}

const app = require('../src/server');
const BASE = 'http://localhost:3123';
let passed = 0;

function check(name, cond, extra = '') {
  if (!cond) throw new Error(`FAIL: ${name} ${extra}`);
  passed++;
  console.log(`  ok — ${name}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, body, token, headers = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
// Signed gateway webhook call (HMAC over "<ts>.<raw body>").
async function webhook(p, body) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${ts}.${raw}`).digest('hex');
  const res = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Signature': `t=${ts},v1=${v1}` },
    body: raw,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

(async () => {
  const server = app.listen(3123, () => console.log('test server on :3123'));
  try {
    console.log('\n-- 2.1 auth');
    let r = await call('POST', '/api/auth/register', { phone: '549396154', password: 'secret123', firstName: 'Kwame', lastName: 'Mensah' });
    check('register 201 + wallet 0.00', r.status === 201 && r.json.data.wallet.availableBalance === 0, JSON.stringify(r.json));
    check('phone normalised to +233', r.json.data.user.phoneNumberE164 === '+233549396154');
    check('tier starts 0', r.json.data.user.loyaltyCurrentTier === 0);
    const token = r.json.data.token;
    r = await call('POST', '/api/auth/register', { phone: '0549396154', password: 'secret123', firstName: 'Kwame', lastName: 'Mensah' });
    check('duplicate phone 409', r.status === 409);
    r = await call('POST', '/api/auth/register', { phone: '12345', password: 'secret123', firstName: 'A', lastName: 'B' });
    check('bad phone 400', r.status === 400);
    r = await call('POST', '/api/auth/login', { phone: '0549396154', password: 'wrong' });
    check('wrong password 401', r.status === 401);
    r = await call('POST', '/api/auth/login', { phone: '0549396154', password: 'secret123' });
    check('login 200 + bizCode 10000', r.status === 200 && r.json.bizCode === 10000);
    const token2 = r.json.data.token;

    console.log('\n-- new signup: accountName + email + password + number');
    r = await call('POST', '/api/auth/signup', { accountName: 'Ama Serwaa', email: 'ama@example.com', password: 'secret123', number: '0241112223' });
    check('signup 201 + accountName split', r.status === 201 && r.json.data.user.accountName === 'Ama Serwaa' && r.json.data.user.firstName === 'Ama' && r.json.data.user.lastName === 'Serwaa' && r.json.data.user.email === 'ama@example.com', JSON.stringify(r.json));
    check('signup wallet 0.00', r.json.data.wallet.availableBalance === 0);
    r = await call('POST', '/api/auth/signup', { accountName: 'Ama Serwaa', email: 'ama@example.com', password: 'secret123', number: '0249998887' });
    check('duplicate email 409', r.status === 409);
    r = await call('POST', '/api/auth/signup', { accountName: 'Ama Serwaa', email: 'ama@example.com', password: 'secret123', number: '0241112223' });
    check('duplicate number 409', r.status === 409);
    r = await call('POST', '/api/auth/signup', { accountName: 'Bad Email', email: 'not-an-email', password: 'secret123', number: '0242223334' });
    check('bad email 400', r.status === 400);
    r = await call('POST', '/api/auth/signup', { accountName: 'No Email', password: 'secret123', number: '0242223334' });
    check('signup without email 400', r.status === 400);
    r = await call('POST', '/api/auth/signup', { email: 'x@example.com', password: 'secret123', number: '0242223334' });
    check('signup without accountName 400', r.status === 400);
    r = await call('POST', '/api/auth/login', { email: 'ama@example.com', password: 'secret123' });
    check('login by email 200', r.status === 200 && r.json.data.user.accountName === 'Ama Serwaa', JSON.stringify(r.json));
    r = await call('POST', '/api/auth/login', { number: '0241112223', password: 'secret123' });
    check('login by number 200', r.status === 200, JSON.stringify(r.json));
    r = await call('POST', '/api/auth/signin', { identifier: 'ama@example.com', password: 'secret123' });
    check('signin alias by email 200', r.status === 200, JSON.stringify(r.json));
    r = await call('POST', '/api/auth/login', { email: 'ama@example.com', password: 'wrong' });
    check('login by email wrong password 401', r.status === 401);

    console.log('\n-- 2.3 deposit: init -> webhook -> credit (idempotent)');
    r = await call('POST', '/api/wallet/deposit/init', { amount: 100, channel: 'MTN_MOMO' }, token2);
    check('deposit init 201 PENDING', r.status === 201 && r.json.data.status === 'PENDING' && r.json.data.promptSent === true, JSON.stringify(r.json));
    const depRef = r.json.data.reference;
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance still 0 before confirm', r.json.data.availableBalance === 0);
    r = await call('POST', '/api/webhooks/momo', { reference: depRef, status: 'SUCCESS', amount: 100 });
    check('unsigned webhook 401', r.status === 401);
    r = await webhook('/api/webhooks/momo', { reference: depRef, status: 'SUCCESS', amount: 100 });
    check('signed webhook 200', r.status === 200, JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 100 after confirm', r.json.data.availableBalance === 100 && r.json.data.withdrawableBalance === 100, JSON.stringify(r.json));
    r = await webhook('/api/webhooks/momo', { reference: depRef, status: 'SUCCESS', amount: 100 });
    check('replayed webhook is no-op', r.json.data.alreadyConfirmed === true);
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance still 100 after replay', r.json.data.availableBalance === 100);

    console.log('\n-- 2.5 sports bet: place -> settle WON');
    const leg = { eventId: 'sr:match:123456', homeTeam: 'Hearts', awayTeam: 'Kotoko', marketId: '1X2', outcome: 'Home', odds: 2.5, matchStartTime: Date.now() + 3600000 };
    r = await call('POST', '/api/bets', { betType: 'SINGLE', stake: 20, selections: [leg] }, token2);
    check('bet placed, potential 50', r.status === 201 && r.json.data.potentialWin === 50, JSON.stringify(r.json));
    const ticket1 = r.json.data.ticketCode;
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 80 after stake', r.json.data.availableBalance === 80);
    r = await call('POST', `/api/bets/${ticket1}/settle`, { result: 'WON' }, token2);
    check('bet WON, payout 50', r.json.data.actualPayout === 50, JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 130 after win', r.json.data.availableBalance === 130);

    console.log('\n-- 2.5 cashout');
    r = await call('POST', '/api/bets', { stake: 10, selections: [{ ...leg, odds: 2 }] }, token2);
    const ticket2 = r.json.data.ticketCode;
    check('cashout value is 70% of potential (14)', r.json.data.cashoutValue === 14, JSON.stringify(r.json));
    r = await call('POST', `/api/bets/${ticket2}/cashout`, {}, token2);
    check('cashed out at 14', r.json.data.actualPayout === 14 && r.json.data.status === 'CASHED_OUT');
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 134 after cashout (130-10+14)', r.json.data.availableBalance === 134, JSON.stringify(r.json));

    console.log('\n-- 2.6 games: wager -> cashout 2.45x, then crash');
    r = await call('POST', '/api/games/aviator/wager', { amount: 10 }, token2);
    check('aviator round open + seed', r.status === 201 && r.json.data.provablyFairSeed, JSON.stringify(r.json));
    const round1 = r.json.data.roundId;
    r = await call('POST', `/api/games/rounds/${round1}/cashout`, { multiplier: 2.45 }, token2);
    check('cashout pays 24.50', r.json.data.payoutAmount === 24.5 && r.json.data.isWin === true, JSON.stringify(r.json));
    r = await call('POST', '/api/games/mines/wager', { amount: 10 }, token2);
    const round2 = r.json.data.roundId;
    r = await call('POST', `/api/games/rounds/${round2}/crash`, {}, token2);
    check('crash pays 0, isWin false', r.json.data.payoutAmount === 0 && r.json.data.isWin === false);
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 138.50 after games (134-10+24.5-10)', r.json.data.availableBalance === 138.5, JSON.stringify(r.json));

    console.log('\n-- 2.7 loyalty + big-win ticker');
    r = await call('GET', '/api/loyalty', undefined, token2);
    check('life wager 50 (20+10+10+10)', r.json.data.lifeWager === 50, JSON.stringify(r.json));
    check('still Standard, next Bronze at 500', r.json.data.currentTier === 0 && r.json.data.nextTier.threshold === 500);
    // Big win: deposit 500 more, wager 250 at 2x = GH₵500 -> ticker.
    r = await call('POST', '/api/wallet/deposit/init', { amount: 500, channel: 'MTN_MOMO' }, token2);
    await webhook('/api/webhooks/momo', { reference: r.json.data.reference, status: 'SUCCESS', amount: 500 });
    r = await call('POST', '/api/games/aviator/wager', { amount: 250 }, token2);
    r = await call('POST', `/api/games/rounds/${r.json.data.roundId}/cashout`, { multiplier: 2 }, token2);
    check('big win pays 500', r.json.data.payoutAmount === 500);
    r = await call('GET', '/api/games/notifications', undefined, token2);
    check('ticker has the big win', r.json.data.length === 1 && r.json.data[0].payoutAmount === 500, JSON.stringify(r.json));
    r = await call('GET', '/api/loyalty', undefined, token2);
    check('life wager 300, still Standard', r.json.data.lifeWager === 300);

    console.log('\n-- 2.4 withdrawal: lock -> auto-settle SUCCESS');
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    const beforeW = r.json.data.availableBalance; // 138.5+500-250+500 = 888.5
    check('balance 888.50 before withdrawal', beforeW === 888.5, JSON.stringify(r.json));
    r = await call('POST', '/api/wallet/withdraw', { amount: 30, channel: 'MTN_MOMO' }, token2);
    check('withdraw PROCESSING + locked', r.status === 201 && r.json.data.status === 'PROCESSING', JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 858.50 while processing', r.json.data.availableBalance === 858.5);
    await sleep(2200);
    r = await call('GET', '/api/wallet/transactions', undefined, token2);
    const wTx = r.json.data.find((t) => t.type === 'WITHDRAWAL');
    check('withdrawal settled SUCCESS', wTx && wTx.status === 'SUCCESS', JSON.stringify(r.json.data.map((t) => [t.type, t.status])));

    console.log('\n-- 2.4 withdrawal failure -> refund');
    r = await call('POST', '/api/wallet/withdraw', { amount: 10, channel: 'MTN_MOMO', forceFail: true }, token2);
    await sleep(2200);
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('failed payout refunded, balance back to 858.50', r.json.data.availableBalance === 858.5, JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/transactions', undefined, token2);
    check('ledger has a REFUND row', r.json.data.some((t) => t.type === 'REFUND'));
    r = await call('POST', '/api/wallet/withdraw', { amount: 99999, channel: 'MTN_MOMO' }, token2);
    check('over-balance withdrawal 400', r.status === 400);

    console.log('\n-- profile update (PATCH /api/user/me)');
    r = await call('PATCH', '/api/user/me', { theme: 'Dark' }, token2);
    check('theme set to Dark', r.status === 200 && r.json.data.user.theme === 'Dark', JSON.stringify(r.json));
    r = await call('PATCH', '/api/user/me', { theme: 'Blue' }, token2);
    check('bad theme 400', r.status === 400);
    r = await call('PATCH', '/api/user/me', { avatar: 'common/avatar/7.png', firstName: 'Kofi' }, token2);
    check('avatar + name updated', r.json.data.user.avatar === 'common/avatar/7.png' && r.json.data.user.firstName === 'Kofi');
    r = await call('PATCH', '/api/user/me', { avatar: 'https://evil.example/x.png' }, token2);
    check('bad avatar path 400', r.status === 400);

    console.log('\n-- fixtures + bet from a real fixture');
    r = await call('GET', '/api/sports/fixtures', undefined, token2);
    check('fixtures list 10, demo flagged', r.status === 200 && r.json.data.demo === true && r.json.data.fixtures.length === 10, JSON.stringify(r.json).slice(0, 200));
    const fx = r.json.data.fixtures[0];
    check('fixture has 1X2 + O/U 2.5 + DC markets', fx.markets['1X2'].length === 3 && fx.markets['Over/Under 2.5'].length === 2 && fx.markets['Double Chance'].length === 3);
    const fOdds = fx.markets['1X2'][0].odds;
    r = await call('POST', '/api/bets', { stake: 20, selections: [{ eventId: fx.eventId, homeTeam: fx.homeTeam, awayTeam: fx.awayTeam, marketId: '1X2', outcome: 'Home', odds: fOdds, matchStartTime: fx.matchStartTime }] }, token2);
    check('bet on fixture placed', r.status === 201 && r.json.data.potentialWin === Math.round(20 * fOdds * 100) / 100, JSON.stringify(r.json));
    const fxTicket = r.json.data.ticketCode;
    r = await call('POST', `/api/bets/${fxTicket}/settle`, { result: 'LOST' }, token2);
    check('fixture bet settled LOST, no payout', r.json.data.actualPayout === 0 && r.json.data.status === 'LOST');
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 838.50 after fixture bet loss (858.50-20)', r.json.data.availableBalance === 838.5, JSON.stringify(r.json));

    console.log('\n-- SYSTEM bet: 2 of 3 at 2.00 each, stake 30');
    const sysLegs = [0, 1, 2].map((i) => ({ eventId: `sr:match:20000${i}`, homeTeam: `Home${i}`, awayTeam: `Away${i}`, marketId: '1X2', outcome: 'Home', odds: 2, matchStartTime: Date.now() + 3600000 }));
    r = await call('POST', '/api/bets', { betType: 'SYSTEM', systemSize: 2, stake: 30, selections: sysLegs }, token2);
    check('system 2/3: 3 combos, potential 120', r.status === 201 && r.json.data.combinations === 3 && r.json.data.potentialWin === 120, JSON.stringify(r.json));
    const sysTicket = r.json.data.ticketCode;
    r = await call('POST', `/api/bets/${sysTicket}/settle`, { result: 'WON', legResults: ['WON', 'WON', 'LOST'] }, token2);
    check('system settles on winning combo only: payout 40', r.json.data.actualPayout === 40 && r.json.data.status === 'WON', JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 848.50 after system win (838.50-30+40)', r.json.data.availableBalance === 848.5, JSON.stringify(r.json));
    r = await call('POST', '/api/bets', { betType: 'SYSTEM', systemSize: 3, stake: 10, selections: sysLegs }, token2);
    check('systemSize 3 of 3 rejected (must be < legs)', r.status === 400);

    console.log('\n-- deposit webhook FAILED marks it failed, no credit');
    r = await call('POST', '/api/wallet/deposit/init', { amount: 50, channel: 'MTN_MOMO' }, token2);
    const failRef = r.json.data.reference;
    r = await webhook('/api/webhooks/momo', { reference: failRef, status: 'FAILED', amount: 50 });
    check('FAILED webhook 200', r.status === 200, JSON.stringify(r.json));
    r = await call('GET', `/api/wallet/deposit/${failRef}`, undefined, token2);
    check('deposit is FAILED', r.json.data.status === 'FAILED', JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance still 848.50 after failed deposit', r.json.data.availableBalance === 848.5);

    console.log('\n-- guards: auth + validation + accumulator bonus');
    r = await call('GET', '/api/wallet/balance');
    check('no token -> 401', r.status === 401);
    r = await call('POST', '/api/games/not-a-game/wager', { amount: 10 }, token2);
    check('unknown game 400', r.status === 400);
    r = await call('POST', '/api/wallet/deposit/init', { amount: 1, channel: 'MTN_MOMO' }, token2);
    check('deposit below min 400', r.status === 400);
    r = await call('POST', '/api/bets', { stake: 10, selections: [{ eventId: 'sr:match:1', homeTeam: 'A', awayTeam: 'B', marketId: '1X2', outcome: 'Home', odds: 1, matchStartTime: Date.now() + 3600000 }] }, token2);
    check('odds 1.00 rejected 400', r.status === 400);
    const accLegs = [0, 1, 2].map((i) => ({ eventId: `sr:match:30000${i}`, homeTeam: `H${i}`, awayTeam: `A${i}`, marketId: '1X2', outcome: 'Home', odds: 2, matchStartTime: Date.now() + 3600000 }));
    r = await call('POST', '/api/bets', { stake: 10, selections: accLegs }, token2);
    check('accumulator 3 legs: potential 84 (80 + 5% bonus)', r.status === 201 && r.json.data.potentialWin === 84 && r.json.data.accumulatorBonus === 4, JSON.stringify(r.json));
    const accTicket = r.json.data.ticketCode;
    r = await call('POST', `/api/bets/${accTicket}/settle`, { result: 'VOID' }, token2);
    check('VOID refunds full stake 10', r.json.data.actualPayout === 10 && r.json.data.status === 'VOID');
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance still 848.50 after VOID refund', r.json.data.availableBalance === 848.5);

    console.log('\n-- v1.2.0 bet tickets: manual, selections, status, delete');
    // §7 example: manual ticket with zero selections, no wallet movement.
    r = await call('POST', '/api/bets/manual', { ticketCode: '482913', betType: 'MULTIPLE', status: 'WON', totalStake: 100, totalOdds: 0, potentialWin: 0, actualPayout: 0, createdAt: 1764559200000, selections: [] }, token2);
    check('manual ticket 201, zero selections', r.status === 201 && r.json.data.totalStake === 100 && r.json.data.totalOdds === 0 && r.json.data.selections.length === 0 && r.json.data.createdAt === 1764559200000, JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('manual ticket moves no money', r.json.data.availableBalance === 848.5, JSON.stringify(r.json));
    // §7 Monaco/Marseille selection on the WON (terminal) ticket: odds and
    // potential recalculate, stored payout does not.
    r = await call('PUT', '/api/bets/482913/selections', { selections: [{ eventId: 'manual-event-1764560000000', homeTeam: 'Monaco', awayTeam: 'Marseille', matchStartTime: 1764559800000, selectionType: 'OVER_UNDER', marketId: 'Over/Under', pick: 'Over 2', outcome: 'Over 2', odds: 1.27, status: 'WON', finalScore: '2:0', matchTracker: true, settledMessage: null }] }, token2);
    check('PUT selections on WON ticket: odds 1.27, potential 127, payout stays 0', r.status === 200 && r.json.data.totalOdds === 1.27 && r.json.data.potentialWin === 127 && r.json.data.actualPayout === 0 && r.json.data.status === 'WON', JSON.stringify(r.json));
    const monaco = r.json.data.selections[0];
    check('Monaco selection round-trips', monaco && monaco.pick === 'Over 2' && monaco.outcome === 'Over 2' && monaco.finalScore === '2:0' && monaco.matchTracker === true && monaco.selectionType === 'OVER_UNDER' && monaco.marketId === 'Over/Under' && monaco.position === 0, JSON.stringify(monaco));
    // §11 nested structure.
    r = await call('GET', '/api/bets/482913', undefined, token2);
    check('§11 fetch: nested ticket with all fields', r.status === 200 && r.json.data.betId && r.json.data.ticketCode === '482913' && r.json.data.betType === 'MULTIPLE' && r.json.data.systemSize === null && r.json.data.totalStake === 100 && r.json.data.totalOdds === 1.27 && r.json.data.potentialWin === 127 && r.json.data.status === 'WON' && r.json.data.canCashout === false && r.json.data.cashoutValue === 0 && r.json.data.selections.length === 1, JSON.stringify(r.json));
    // Open manual ticket + PUT: VOID leg counts as 1.0.
    r = await call('POST', '/api/bets/manual', { ticketCode: 'OPEN01', betType: 'MULTIPLE', status: 'OPEN', totalStake: 50, selections: [] }, token2);
    check('open manual ticket 201', r.status === 201 && r.json.data.status === 'OPEN', JSON.stringify(r.json));
    r = await call('PUT', '/api/bets/OPEN01/selections', { selections: [
      { eventId: 'ev-1', homeTeam: 'A', awayTeam: 'B', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Home', outcome: 'Home', odds: 2, status: 'VOID' },
      { eventId: 'ev-2', homeTeam: 'C', awayTeam: 'D', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Away', outcome: 'Away', odds: 1.5, status: 'PENDING' },
    ] }, token2);
    check('open ticket recalc: VOID leg = 1.0, odds 1.5, potential 75', r.status === 200 && r.json.data.totalOdds === 1.5 && r.json.data.potentialWin === 75 && r.json.data.status === 'OPEN' && r.json.data.actualPayout === 0, JSON.stringify(r.json));
    // REFUNDED terminal guard: status-set, then settle/cashout/status all 409.
    r = await call('POST', '/api/bets/manual', { ticketCode: 'REF001', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [] }, token2);
    check('REFUNDED-guard ticket created', r.status === 201, JSON.stringify(r.json));
    r = await call('POST', '/api/bets/REF001/status', { status: 'REFUNDED' }, token2);
    check('status -> REFUNDED refunds stake', r.status === 200 && r.json.data.status === 'REFUNDED' && r.json.data.actualPayout === 10, JSON.stringify(r.json));
    r = await call('POST', '/api/bets/REF001/settle', { result: 'WON' }, token2);
    check('settle REFUNDED ticket 409', r.status === 409);
    r = await call('POST', '/api/bets/REF001/cashout', {}, token2);
    check('cashout REFUNDED ticket 409', r.status === 409);
    r = await call('POST', '/api/bets/REF001/status', { status: 'WON' }, token2);
    check('status REFUNDED -> WON 409', r.status === 409);
    r = await call('POST', '/api/bets/REF001/status', { status: 'CASHED_OUT' }, token2);
    check('status -> CASHED_OUT 409 (cashout endpoint only)', r.status === 409);
    // REFUNDED selection guard: flipping a REFUNDED leg to WON -> 409.
    r = await call('POST', '/api/bets/manual', { ticketCode: 'REFSEL', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [{ eventId: 'ev-ref', homeTeam: 'A', awayTeam: 'B', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Home', outcome: '', odds: 1.8, status: 'REFUNDED' }] }, token2);
    check('manual ticket with REFUNDED leg 201', r.status === 201, JSON.stringify(r.json));
    r = await call('PUT', '/api/bets/REFSEL/selections', { selections: [{ eventId: 'ev-ref', homeTeam: 'A', awayTeam: 'B', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Home', outcome: 'Home', odds: 1.8, status: 'WON' }] }, token2);
    check('flip REFUNDED leg to WON 409', r.status === 409);
    r = await call('GET', '/api/bets/REFSEL', undefined, token2);
    check('REFUNDED leg unchanged after blocked PUT', r.json.data.selections[0].status === 'REFUNDED', JSON.stringify(r.json));
    // Settle REFUNDED / CANCELLED on placed bets refunds the stake.
    r = await call('POST', '/api/bets', { betType: 'SINGLE', stake: 10, selections: [{ ...leg, odds: 2 }] }, token2);
    const refundTicket = r.json.data.ticketCode;
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance 838.50 after refund-test stake', r.json.data.availableBalance === 838.5, JSON.stringify(r.json));
    r = await call('POST', `/api/bets/${refundTicket}/settle`, { result: 'REFUNDED' }, token2);
    check('settle REFUNDED refunds stake 10', r.json.data.actualPayout === 10 && r.json.data.status === 'REFUNDED', JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance back to 848.50 after REFUNDED settle', r.json.data.availableBalance === 848.5, JSON.stringify(r.json));
    r = await call('POST', '/api/bets', { betType: 'SINGLE', stake: 10, selections: [{ ...leg, odds: 2 }] }, token2);
    const cancelTicket = r.json.data.ticketCode;
    r = await call('POST', `/api/bets/${cancelTicket}/settle`, { result: 'CANCELLED' }, token2);
    check('settle CANCELLED refunds stake 10', r.json.data.actualPayout === 10 && r.json.data.status === 'CANCELLED', JSON.stringify(r.json));
    r = await call('GET', '/api/wallet/balance', undefined, token2);
    check('balance back to 848.50 after CANCELLED settle', r.json.data.availableBalance === 848.5, JSON.stringify(r.json));
    // DELETE removes the ticket and its selections (cascade).
    r = await call('POST', '/api/bets/manual', { ticketCode: 'DEL001', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [{ eventId: 'ev-del', homeTeam: 'A', awayTeam: 'B', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Home', odds: 1.9 }] }, token2);
    check('delete-test ticket created', r.status === 201 && r.json.data.selections.length === 1, JSON.stringify(r.json));
    r = await call('DELETE', '/api/bets/DEL001', undefined, token2);
    check('DELETE ticket 200 + deleted true', r.status === 200 && r.json.data.deleted === true, JSON.stringify(r.json));
    r = await call('GET', '/api/bets/DEL001', undefined, token2);
    check('GET after DELETE 404', r.status === 404);
    // Manual validation guards.
    r = await call('POST', '/api/bets/manual', { ticketCode: '482913', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [] }, token2);
    check('duplicate ticketCode 409', r.status === 409);
    r = await call('POST', '/api/bets/manual', { ticketCode: 'abc', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [] }, token2);
    check('bad ticketCode 400', r.status === 400);
    r = await call('POST', '/api/bets/manual', { ticketCode: 'BAD001', betType: 'MULTIPLE', status: 'OPEN', totalStake: 10, selections: [{ eventId: 'ev-bad', homeTeam: 'A', awayTeam: 'B', matchStartTime: Date.now() + 3600000, selectionType: 'STRAIGHT', marketId: '1X2', pick: 'Home', odds: 0 }] }, token2);
    check('bad selection odds 400', r.status === 400);
    // Migration: v1.1.0-shaped DB + one old bet reads back via the new app.
    const migOut = execFileSync('node', [path.join(__dirname, 'migrate-check.js'), path.join(__dirname, 'mig-test.db'), '3124'], { encoding: 'utf8' });
    const mig = JSON.parse(migOut);
    check('migration: bet_tickets + bet_selections tables exist', mig.tables.includes('bet_tickets') && mig.tables.includes('bet_selections') && !mig.tables.includes('bet_orders'), JSON.stringify(mig.tables));
    check('migration: new columns present', mig.ticketCols.includes('total_stake_pesewas') && mig.ticketCols.includes('currency') && mig.ticketCols.includes('updated_at') && mig.selectionCols.includes('bet_id') && mig.selectionCols.includes('position'), JSON.stringify({ t: mig.ticketCols, s: mig.selectionCols }));
    check('migration: old bet reads back via app', mig.status === 200 && mig.bet && mig.bet.totalStake === 20 && mig.bet.totalOdds === 2.5 && mig.bet.potentialWin === 50 && mig.bet.selections.length === 2 && mig.bet.selections[0].position === 0 && mig.bet.selections[1].position === 1, migOut.slice(0, 500));

    console.log('\n-- ledger + logout');
    r = await call('GET', '/api/wallet/transactions', undefined, token2);
    const types = r.json.data.map((t) => t.type);
    check('ledger covers DEPOSIT/BET_STAKE/BET_PAYOUT/GAME_WAGER/GAME_WIN/WITHDRAWAL/REFUND',
      ['DEPOSIT', 'BET_STAKE', 'BET_PAYOUT', 'GAME_WAGER', 'GAME_WIN', 'WITHDRAWAL', 'REFUND'].every((t) => types.includes(t)),
      types.join(','));
    check('every row has balanceBefore/After', r.json.data.every((t) => typeof t.balanceBefore === 'number' && typeof t.balanceAfter === 'number'));
    r = await call('POST', '/api/auth/logout', {}, token2);
    check('logout 200', r.status === 200);
    r = await call('GET', '/api/user/me', undefined, token2);
    check('token dead after logout (401)', r.status === 401);

    console.log(`\nALL ${passed} CHECKS PASSED`);
  } catch (e) {
    console.error(`\n${e.message}\n${passed} checks passed before failure`);
    process.exitCode = 1;
  } finally {
    server.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${process.env.DATABASE_PATH}${suffix}`); } catch {}
    }
  }
})();
