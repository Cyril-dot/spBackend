# Coverage audit — CUSTOM_BACKEND_DESIGN.md vs this build

Checked line by line against the design doc, 2026-11-21.
Test suite: `npm test` — **105/105 checks passed** (v1.2.0, 2026-12-01: +30 bet-ticket storage checks).

## §1 Entities — every field

| Entity | Fields | Status |
|---|---|---|
| User | id, phone, phoneCountryCode, phoneNumberE164, passwordHash, firstName, lastName, email, birthday, avatar, avatarFrame, theme, nicknameVerified, loyaltyCurrentTier, loyaltyHistoryHighestTier, loyaltyLifeWager, status, createTime, lastLoginTime | ✅ all stored + returned by `/api/user/me` (+ `accountName`, computed as firstName + lastName, v1.1.0) |
| Wallet | id, userId, currency, availableBalance, bonusBalance, withdrawableBalance, totalBalance (computed), updatedAt | ✅ all present |
| Transaction | id, reference, userId, type, amount, fee, currency, channel, accountNumber, status, balanceBefore, balanceAfter, createdAt, completedAt | ✅ all present; `fee` is 0 on the mock gateway |
| BetTicket (v1.2.0) | id, ticketCode, userId, betType, systemSize, status, currency, totalStake, totalOdds, accumulatorBonus, potentialWin, actualPayout, canCashout, cashoutValue, createdAt, settledAt, updatedAt | ✅ all present in `bet_tickets` (renamed from `bet_orders`, pesewas columns, `currency`/`updated_at` added; v1.1.0 DBs migrate in place) |
| BetSelection (v1.2.0) | id, betId, position, eventId, homeTeam, awayTeam, marketId, selectionType, pick, outcome, odds, status, finalScore, matchTracker, settledMessage, matchStartTime, createdAt, updatedAt | ✅ all present in `bet_selections` (`bet_order_id` → `bet_id`, ON DELETE CASCADE, unique `(bet_id, position)`) |
| GameRound | id, gameId, userId, wagerAmount, multiplier, payoutAmount, netResult, isWin, provablyFairSeed, createdAt, settledAt | ✅ all present (+ `status` IN_PROGRESS/SETTLED, needed for the flow) |
| GameNotification | (implied by §2.6: big-win broadcast ticker) | ✅ `game_notifications` table + `GET /api/games/notifications` |

## §2 Functional requirements

| Req | What the doc asks | Where it lives | Test |
|---|---|---|---|
| 2.1 Signup | GH phone validation (+233 / 0 / 9-digit), duplicate reject, bcrypt hash, wallet 0.00 created, tier 0, token + profile | `POST /api/auth/register` | ✅ duplicate 409, bad phone 400 |
| 2.1 Signup v1.1.0 | accountName + email + password + number; email required + valid + unique (409), accountName split to first/last, `number` accepts phone/number/mobile | `POST /api/auth/signup` (alias of register) | ✅ signup 201, duplicate email/number 409, bad/missing email 400, missing accountName 400 |
| 2.1 Login | phone + hash check, bearer token, `bizCode: 10000` | `POST /api/auth/login` | ✅ wrong password 401 |
| 2.1 Login v1.1.0 | phone/number OR email + password; `identifier` field also accepted | `POST /api/auth/login`, alias `POST /api/auth/signin` | ✅ login by email/number 200, signin alias 200, wrong password 401 |
| 2.1 Profile sync | tier, life wager, avatar, personal details | `GET /api/user/me` | ✅ |
| 2.1 Logout / deactivate | invalidate tokens; status DEACTIVATED | `POST /api/auth/logout`, `POST /api/auth/deactivate` | ✅ token dead after logout (401) |
| 2.1 Profile update | (entity carries theme/avatar/names — no flow in doc, added so the fields aren't dead) | `PATCH /api/user/me` | ✅ theme/avatar validation (+ accountName split, v1.1.0) |
| 2.2 Balance query | available, bonus, currency | `GET /api/wallet/balance` | ✅ |
| 2.2 Double-entry ledger | every credit/debit writes a Transaction with balanceBefore/After, atomic with wallet | `src/ledger.js` `applyWalletChange` + `atomic()` | ✅ every row has both balances; replay/failed paths |
| 2.3 Deposit init | min/max validation, PENDING Transaction, STK push to MoMo number (MTN/Telecel/AT) | `POST /api/wallet/deposit/init` | ✅ PENDING, balance still 0 |
| 2.3 Deposit confirm | webhook, signature verify, SUCCESS → atomic credit available + withdrawable | `POST /api/webhooks/momo` | ✅ unsigned 401, signed credits once, replay no-op |
| 2.3 Deposit failed | (doc doesn't say — added: a FAILED callback must not leave the deposit PENDING forever) | `POST /api/webhooks/momo` status FAILED | ✅ marked FAILED, no credit |
| 2.4 Withdrawal request | session check, min limits, withdrawable >= amount, immediate lock + debit | `POST /api/wallet/withdraw` | ✅ PROCESSING, balance locked at once |
| 2.4 Payout execution | dispatch to provider; SUCCESS → SUCCESS; FAILED → FAILED + refund | `POST /api/webhooks/momo-payout` + mock auto-settler | ✅ both paths, REFUND ledger row |
| 2.5 Sports betting | **§2.5 is missing from the doc file** — built from §1.4 entities: place (debit, locked odds), cashout, settle WON/LOST/VOID, SYSTEM bets (stake split over combinations) | `POST /api/bets`, `/cashout`, `/settle`, `GET /api/bets[/:ticket]` | ✅ SINGLE/MULTIPLE/SYSTEM maths, cashout 70%, VOID refund |
| Bet tickets v1.2.0 | Spec-shaped storage + manual history, selections replace, status set, delete; REFUNDED terminal for tickets and selections; §8 payout table | `POST /api/bets/manual`, `PUT /api/bets/:ticket/selections`, `POST /api/bets/:ticket/status`, `DELETE /api/bets/:ticket`, settle now accepts REFUNDED/CANCELLED | ✅ §7 manual 201 + zero selections, Monaco PUT (odds 1.27 / potential 127, payout stays 0), OPEN recalc with VOID leg = 1.0, REFUNDED guards 409, settle REFUNDED/CANCELLED refunds stake, DELETE cascades, duplicate/bad ticketCode 409/400, bad odds 400 |
| Bet tickets migration v1.2.0 | v1.1.0 DB (`bet_orders`/`bet_order_id`) migrates to `bet_tickets`/`bet_id` keeping rows; fresh DBs created spec-shaped | `src/db.js` `migrateBetTables()` | ✅ throwaway v1.1.0 DB + one old bet reads back via the app (stake 20, odds 2.5, 2 selections, positions 0/1) |
| 2.5 Fixtures | (no feed in the doc — added so the sportsbook has matches to bet on) | `GET /api/sports/fixtures[/:eventId]` — demo data, flagged `demo: true` | ✅ 10 fixtures, 3 markets each |
| 2.6 Games handshake | auth + real-time balance to the game runtime | `GET /api/games/balance` | ✅ |
| 2.6 Wager debit | balance check, atomic debit, round in progress, lifeWager += wager | `POST /api/games/:gameId/wager` | ✅ Aviator + Mines |
| 2.6 Resolution | cashout at multiplier M → payout = wager × M, credit; crash → 0; big win → ticker | `POST /api/games/rounds/:id/cashout`, `/crash` | ✅ 2.45x pays 24.50, crash pays 0, GH₵500 win on ticker |
| 2.7 Turnover tracking | every sports stake + game wager adds to loyaltyLifeWager | `addLifeWager()` in `src/ledger.js` | ✅ life wager 50 → 300 → 360 across the suite |
| 2.7 Tiers | milestones, promotion, history-highest, avatar frames | `src/utils.js` TIERS + `GET /api/loyalty` | ✅ Standard → next Bronze at 500 |

## Known limits (honest, not hidden)

- **MoMo is a mock** (`src/gateway.js`): it pretends the STK push and
  auto-settles withdrawals. The webhook shape is the real HMAC one, so
  swapping in ShinobiPay means replacing two functions in that one file.
- **Crash multiplier is client-driven**: the game client sends the multiplier
  it cashed out at. A production crash engine needs server-side round timing
  (crash point decided on the server). This build validates multiplier ≥ 1
  and settles atomically, but it is demo-grade fairness, not server-authoritative.
- **Fixtures are demo data** (`src/fixtures.js`), not a live odds feed.
- **If the server restarts, a PROCESSING withdrawal stays PROCESSING** until
  the payout webhook arrives — the mock auto-settler only runs in-memory.
- **`bonusBalance` has no grant path**: the doc defines the field but no
  promotion flow that credits it, so nothing grants bonus yet.
- **`nicknameVerified` has no verification flow** in the doc: the field is
  stored and returned, default false.
- **No admin panel**: the doc defines no admin flows, so none was built.
