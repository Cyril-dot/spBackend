# SportyBet Core Services — Backend

Standalone backend built from `CUSTOM_BACKEND_DESIGN.md`: Auth, Wallet,
Deposits, Withdrawals, Sports Betting, SportyGames, Loyalty.
Node.js + Express + SQLite (built-in `node:sqlite`, no native addons).
Money is stored as integer pesewas in the DB and spoken as decimal GHS
in the API, so `GH₵24.50` never becomes `24.499999`.

## The flow

```
REGISTER (phone +233/0/9-digit, bcrypt hash)
  -> Wallet created at 0.00, loyalty Tier 0, JWT issued
  -> GET /api/user/me            profile + tier + life wager + wallet

DEPOSIT
  POST /api/wallet/deposit/init  {amount, channel} -> PENDING, STK push sent
  MoMo webhook POST /api/webhooks/momo {reference, status:SUCCESS} + HMAC
  -> SUCCESS, wallet credited (available + withdrawable), idempotent on replay

BET / PLAY
  POST /api/bets                 stake debited, odds locked, lifeWager += stake
  POST /api/bets/:ticket/settle {WON|LOST|VOID|REFUNDED|CANCELLED} -> payout credited (or stake refunded on VOID/REFUNDED/CANCELLED)
  POST /api/bets/manual          history ticket, no wallet movement
  PUT  /api/bets/:ticket/selections -> replace legs, recalc odds/potential only
  POST /api/bets/:ticket/status  authoritative status set, no wallet movement
  DELETE /api/bets/:ticket       delete ticket + selections
  POST /api/bets/:ticket/cashout -> 70% of potential win, credited at once
  POST /api/games/:game/wager    debit -> round IN_PROGRESS + provably-fair seed
  POST /api/games/rounds/:id/cashout {multiplier} -> wager x M credited
  POST /api/games/rounds/:id/crash   -> payout 0
  payout >= GH₵500 -> published to GET /api/games/notifications (live ticker)

WITHDRAW
  POST /api/wallet/withdraw      checks withdrawable >= amount, then LOCKS +
                                 debits at once (can't be re-wagered) -> PROCESSING
  payout webhook POST /api/webhooks/momo-payout {reference, SUCCESS|FAILED} + HMAC
  -> SUCCESS, or FAILED -> amount REFUNDED to wallet + REFUND ledger row

LOYALTY (after every stake / wager)
  lifeWager crosses a threshold -> tier up, highest tier kept, avatar frame unlocked
  GET /api/loyalty              current tier, next tier, remaining amount
```

Every credit/debit writes a `Transaction` ledger row with `balanceBefore` /
`balanceAfter` inside the same DB transaction as the wallet update — the
wallet and the ledger can never disagree. A repeated deposit webhook is a
no-op (balance credited once).

## Run it

```bash
npm install
cp .env.example .env   # set JWT_SECRET + WEBHOOK_SECRET
npm start              # http://localhost:3000
npm test               # end-to-end flow test, 105 checks, throwaway DB
```

Needs Node 22.5+ (for built-in `node:sqlite`). Data lives in `sportybet.db`.

## API

All responses: `{ bizCode: 10000, data: {...} }` on success
(`bizCode: 10000` is the mobile-client contract from spec §2.1).
Auth: `Authorization: Bearer <token>` except register/login/webhooks.

| Method | Route | What it does |
|---|---|---|
| GET | `/health` | up / time |
| POST | `/api/auth/register` | accountName, email, password, number (phone) — or legacy phone, password, firstName, lastName, email?, birthday? (YYYYMMDD) |
| POST | `/api/auth/signup` | alias of register — same body, same 201 + token + profile + wallet |
| POST | `/api/auth/login` | phone/number OR email + password -> token + profile + wallet |
| POST | `/api/auth/signin` | alias of login — same body |
| GET | `/api/user/me` | profile sync (tier, life wager, avatar, accountName) |
| PATCH | `/api/user/me` | update theme (Light/Dark), names / accountName, avatar (`common/avatar/<n>.png`) |
| POST | `/api/auth/logout` | invalidates this token |
| POST | `/api/auth/deactivate` | status DEACTIVATED + all sessions revoked |
| GET | `/api/wallet/balance` | available / bonus / withdrawable / total, GHS |
| GET | `/api/wallet/transactions?limit=50` | full ledger, newest first |
| POST | `/api/wallet/deposit/init` | amount, channel (MTN_MOMO / VODAFONE_CASH / AIRTELTIGO_MONEY) |
| GET | `/api/wallet/deposit/:reference` | deposit status |
| POST | `/api/webhooks/momo` | gateway deposit callback, HMAC `X-Gateway-Signature: t=<ts>,v1=<hex>` |
| POST | `/api/wallet/withdraw` | amount, channel; `forceFail: true` simulates a rejected payout |
| POST | `/api/webhooks/momo-payout` | payout callback, same HMAC scheme |
| POST | `/api/bets` | betType (SINGLE/MULTIPLE/SYSTEM + systemSize), stake, selections[] (eventId, teams, marketId, outcome?, selectionType?, pick?, odds, matchStartTime) |
| POST | `/api/bets/manual` | manual history ticket: ticketCode, betType, status, totalStake, totalOdds?, potentialWin?, actualPayout?, selections[] (may be empty) — no wallet movement |
| GET | `/api/bets` / `/api/bets/:ticketCode` | betslips + legs |
| GET | `/api/sports/fixtures` / `/api/sports/fixtures/:eventId` | demo fixtures (flagged `demo: true`) with 1X2, Over/Under 2.5, Double Chance markets |
| POST | `/api/bets/:ticketCode/cashout` | early cashout |
| POST | `/api/bets/:ticketCode/settle` | result WON / LOST / VOID / REFUNDED / CANCELLED (+ optional legResults[]) |
| PUT | `/api/bets/:ticketCode/selections` | replace selections (renumbered 0..); recalculates totalOdds + potentialWin, never status or actualPayout |
| POST | `/api/bets/:ticketCode/status` | authoritative status set (manual/history tickets); no wallet movement |
| DELETE | `/api/bets/:ticketCode` | delete ticket + selections (cascade) |
| GET | `/api/games/balance` | balance handshake for the game runtime |
| POST | `/api/games/:gameId/wager` | aviator, sporty-jet, lucky-numbers, mines, roulette, spin |
| POST | `/api/games/rounds/:id/cashout` | { multiplier } |
| POST | `/api/games/rounds/:id/crash` | lost round |
| GET | `/api/games/rounds` | my rounds |
| GET | `/api/games/notifications` | live-winner ticker |
| GET | `/api/loyalty` | tier, progress, thresholds |

## Defaults I chose (yours to change — none of these are in the doc)

Set them in `.env` or say the word and I'll change them:

- Min deposit GH₵5, max GH₵50,000; min withdrawal GH₵10, max GH₵50,000; min stake/wager GH₵1
- Tiers: Standard 0, Bronze 500, Silver 2,500, Gold 10,000, Platinum 25,000, Diamond 50,000 (life wager, GHS)
- Accumulator bonus: MULTIPLE with 3–4 legs +5% of stake×odds, 5+ legs +10%
- Cashout value: 70% of potential win, offered while the bet is OPEN
- Big-win ticker threshold: GH₵500 payout

## Two gaps in the doc, filled

- **§1.5 and §2.5 are missing from the file** (it jumps 1.4 → 1.6 and 2.4 → 2.6).
  §2.5 (sports bet placement / cashout / settlement) is built from the §1.4
  `BetOrder` / `BetSelection` entities. If your §2.5 says something
  different, send it and I'll match it exactly.
- **No real MoMo provider is wired.** `src/gateway.js` is a mock that sends
  the STK push and auto-settles withdrawals (`MOCK_AUTO_SETTLE=true`), but
  the webhook shape is the real one — HMAC-SHA256 `t=<ts>,v1=<hex>` — so
  swapping in ShinobiPay means replacing `sendPrompt()` /
  `mockSettleWithdrawal()` in that one file, not touching any route.
  `POST /api/dev/deposit-confirm` simulates a confirmed payment for local
  testing (disabled when `NODE_ENV=production`).

## Verified

## Signup & login (v1.1.0)

Signup takes account name, email, password and number:

```json
POST /api/auth/signup
{ "accountName": "Kofi Mensah", "email": "kofi@example.com", "password": "secret123", "number": "0549396154" }
```

`accountName` is split into `firstName` / `lastName` ("Kofi" / "Mensah") and returned as `user.accountName` on every profile. Email must be valid and is unique (duplicate email → 409, same as duplicate number → 409). `number` accepts `0549396154`, `549396154`, `+233549396154` or `233549396154`. The old register shape (`firstName` + `lastName`, email optional) still works on both `/api/auth/register` and `/api/auth/signup`.

Login takes phone/number **or** email:

```json
POST /api/auth/login
{ "email": "kofi@example.com", "password": "secret123" }
{ "number": "0549396154", "password": "secret123" }
```

`/api/auth/signin` is an alias of login. Wrong password → 401 either way.

## Bet tickets (v1.2.0)

Storage is `bet_tickets` / `bet_selections` (SQLite adaptation of `BET_TICKET_STORAGE_SCHEMA.md`): money in integer pesewas, timestamps as epoch ms, positions 0-based, enums enforced in code. Fresh DBs are created spec-shaped; v1.1.0 DBs (`bet_orders` / `bet_selections.bet_order_id`) migrate in place in `src/db.js` — old bets keep reading back. Never stored: `kickoffLabel`, formatted currency, display names, counts, colours, or a `refunded` boolean.

- **Manual ticket** — `POST /api/bets/manual` saves a history ticket with no wallet movement. `ticketCode` must be 6 uppercase `[A-Z0-9]{6}` and unique (409 if taken). `betType` defaults to `MULTIPLE`, `status` defaults to `OPEN`, zero selections allowed. `potentialWin` / `actualPayout` default per the payout table below; `settledAt` defaults to `createdAt` for terminal statuses.
- **Replace selections** — `PUT /api/bets/:ticketCode/selections` deletes the old legs and inserts the new list renumbered 0... Each selection needs `eventId`, `homeTeam`, `awayTeam`, `marketId`, `matchStartTime`, `selectionType`, `odds > 0`. It recalculates `totalOdds` (VOID/REFUNDED leg = 1.0) and `potentialWin = round(stake × totalOdds) + accumulatorBonus`, but never changes the ticket status and never recalculates `actualPayout`.
- **Set status** — `POST /api/bets/:ticketCode/status` sets the ticket status authoritatively, with no wallet movement. `CASHED_OUT` is only set via the cashout endpoint (409 here).
- **Terminal rules** — a `REFUNDED` ticket can never move to another status (settle, cashout and status-change all 409); a `REFUNDED` selection cannot flip to another status or be dropped in a selections replace (409); terminal tickets cannot return to `OPEN` (409). Ticket and selection results are independent: editing selections never changes the stored ticket status.

Payout table (spec §8):

| Stored ticket status | `actualPayout` |
| :--- | :--- |
| `OPEN` | `0` |
| `WON` | `potentialWin` |
| `LOST` | `0` |
| `VOID` / `REFUNDED` / `CANCELLED` | full stake refund |
| `CASHED_OUT` | persisted cashout value |

`POST /api/bets/:ticketCode/settle` now also accepts `REFUNDED` and `CANCELLED` (both refund the stake to the wallet, `REFUND` ledger row, as `VOID` already did).

`npm test` — **105/105 checks passed**: register/duplicate/bad phone/login,
deposit init → unsigned webhook rejected → signed webhook credits once →
replay is a no-op → FAILED webhook marks the deposit failed with no credit,
bet place/settle WON, cashout at 70%, SYSTEM 2-of-3 maths (stake 30 → 3
combos → potential 120 → one winning combo pays 40), accumulator bonus
(3 legs at 2.00, stake 10 → potential 84), VOID refunds the full stake,
Aviator 2.45x win, crash loss, loyalty tracking, big-win ticker at GH₵500,
withdrawal lock → auto-settle SUCCESS, failed payout → full refund + REFUND
row, over-balance withdrawal rejected, profile update + validation, fixtures
list, auth/validation guards, logout kills the token.

`COVERAGE.md` maps every line of the design doc to the code and the test
that proves it, including the known limits (mock MoMo, demo fixtures,
client-driven crash multiplier).
