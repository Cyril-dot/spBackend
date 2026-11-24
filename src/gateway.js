// MoMo gateway adapter (spec 2.3 / 2.4).
//
// TODAY this is a mock provider: it pretends to send the STK push and it
// settles withdrawals after a short delay. The shape is the real one —
// webhook callbacks carry an HMAC-SHA256 signature over "<timestamp>.<raw body>"
// in the X-Gateway-Signature header, exactly like the Stripe-style header
// the doc asks for — so swapping in ShinobiPay / a real MoMo aggregator means
// replacing sendPrompt() and settleWithdrawal() here, not touching any route.
//
// Real provider wiring (when keys exist):
//   1. sendPrompt(): POST the provider's collections endpoint.
//   2. Webhook: provider calls POST /api/webhooks/momo with the same signature
//      scheme; confirmDeposit() below already handles it.
//   3. settleWithdrawal(): POST the provider's payout endpoint; the payout
//      webhook POST /api/webhooks/momo-payout settles or refunds.
const crypto = require('crypto');
const { db, atomic } = require('./db');
const { nowMs, toMajor } = require('./utils');
const { getWallet, applyWalletChange } = require('./ledger');

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'dev-only-change-me';
const AUTO_SETTLE = process.env.MOCK_AUTO_SETTLE !== 'false';

function signPayload(rawBody, ts) {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
}
function verifySignature(rawBody, ts, signature) {
  if (!ts || !signature) return false;
  if (Math.abs(Date.now() - Number(ts) * 1000) > 300000) return false; // 5-min tolerance
  const expected = `t=${ts},v1=${signPayload(rawBody, ts)}`;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

// Mock STK push: in production this POSTs to the provider. Here it just logs
// the prompt the user would approve on their phone.
function sendPrompt({ phoneE164, amountMinor, channel, reference }) {
  console.log(`[momo] STK push ${reference}: GH₵${toMajor(amountMinor)} -> ${phoneE164} via ${channel}`);
  return { promptSent: true, channel };
}

// Called by the deposit webhook once the provider confirms payment (2.3 step 2).
// Idempotent: a repeated callback for an already-SUCCESS transaction is a no-op.
function confirmDeposit(reference) {
  return atomic(() => {
    const tx = db.prepare('SELECT * FROM transactions WHERE reference = ?').get(reference);
    if (!tx) throw Object.assign(new Error('Unknown deposit reference'), { code: 404 });
    if (tx.type !== 'DEPOSIT') throw Object.assign(new Error('Not a deposit'), { code: 400 });
    if (tx.status === 'SUCCESS') return { already: true, tx };
    if (tx.status !== 'PENDING') throw Object.assign(new Error(`Deposit is ${tx.status}`), { code: 409 });
    const wallet = getWallet(tx.user_id);
    const before = wallet.available_minor;
    const after = before + tx.amount_minor;
    const now = nowMs();
    db.prepare('UPDATE wallets SET available_minor = ?, withdrawable_minor = ?, updated_at = ? WHERE user_id = ?')
      .run(after, wallet.withdrawable_minor + tx.amount_minor, now, tx.user_id);
    db.prepare('UPDATE transactions SET status = ?, balance_before_minor = ?, balance_after_minor = ?, completed_at = ? WHERE id = ?')
      .run('SUCCESS', before, after, now, tx.id);
    return { already: false, tx: { ...tx, status: 'SUCCESS' } };
  });
}

// Called by the payout webhook (or the mock auto-settler). success=false
// refunds the locked amount back to the wallet (spec 2.4 step 2).
function settleWithdrawal(reference, success) {
  return atomic(() => {
    const tx = db.prepare('SELECT * FROM transactions WHERE reference = ?').get(reference);
    if (!tx) throw Object.assign(new Error('Unknown withdrawal reference'), { code: 404 });
    if (tx.type !== 'WITHDRAWAL') throw Object.assign(new Error('Not a withdrawal'), { code: 400 });
    if (tx.status === 'SUCCESS' || tx.status === 'FAILED') return { already: true, tx };
    if (tx.status !== 'PROCESSING') throw Object.assign(new Error(`Withdrawal is ${tx.status}`), { code: 409 });
    const now = nowMs();
    if (success) {
      db.prepare('UPDATE transactions SET status = ?, completed_at = ? WHERE id = ?')
        .run('SUCCESS', now, tx.id);
      return { already: false, tx: { ...tx, status: 'SUCCESS' } };
    }
    // Refund the locked debit.
    const wallet = getWallet(tx.user_id);
    const before = wallet.available_minor;
    const after = before + tx.amount_minor;
    db.prepare('UPDATE wallets SET available_minor = ?, withdrawable_minor = ?, updated_at = ? WHERE user_id = ?')
      .run(after, wallet.withdrawable_minor + tx.amount_minor, now, tx.user_id);
    db.prepare(`UPDATE transactions SET status = ?, balance_before_minor = ?,
      balance_after_minor = ?, completed_at = ? WHERE id = ?`)
      .run('FAILED', before, after, now, tx.id);
    // Refund leg in the ledger so the money trail is complete.
    const { newId, newRef } = require('./utils');
    db.prepare(`INSERT INTO transactions
      (id, reference, user_id, type, amount_minor, fee_minor, currency, channel,
       account_number, status, balance_before_minor, balance_after_minor, meta, created_at, completed_at)
      VALUES (?, ?, ?, 'REFUND', ?, 0, 'GHS', ?, ?, 'SUCCESS', ?, ?, ?, ?, ?)`)
      .run(newId(), newRef('RFD'), tx.user_id, tx.amount_minor, tx.channel,
        tx.account_number, before, after,
        JSON.stringify({ refundOf: tx.reference }), now, now);
    return { already: false, tx: { ...tx, status: 'FAILED' }, refunded: true };
  });
}

// Mock provider: pretend the payout went out a moment after the request.
// forceFail simulates a rejected payout so the refund path can be tested.
function mockSettleWithdrawal(reference, forceFail) {
  if (!AUTO_SETTLE) return;
  setTimeout(() => {
    try {
      const out = settleWithdrawal(reference, !forceFail);
      console.log(`[momo] payout ${reference}: ${out.tx.status}${out.refunded ? ' (refunded)' : ''}`);
    } catch (e) {
      console.log(`[momo] payout ${reference} settle error: ${e.message}`);
    }
  }, 1500);
}

module.exports = { sendPrompt, confirmDeposit, settleWithdrawal, mockSettleWithdrawal, verifySignature, signPayload };
