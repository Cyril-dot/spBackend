// Double-entry ledger (spec 2.2): every credit/debit writes a Transaction row
// with balanceBefore / balanceAfter, inside the same DB transaction as the
// wallet update, so the wallet and the ledger can never disagree.
const { db, atomic } = require('./db');
const { newId, newRef, nowMs, toMajor, tierForLifeWager } = require('./utils');

function getWallet(userId) {
  return db.prepare('SELECT * FROM wallets WHERE user_id = ?').get(userId);
}

function walletView(w) {
  return {
    currency: w.currency,
    availableBalance: toMajor(w.available_minor),
    bonusBalance: toMajor(w.bonus_minor),
    withdrawableBalance: toMajor(w.withdrawable_minor),
    totalBalance: toMajor(w.available_minor + w.bonus_minor),
    updatedAt: w.updated_at,
  };
}

// Apply a signed delta (in pesewas) to available + withdrawable, and write the
// ledger row. Caller must already be inside atomic() OR this runs standalone.
// deltaMinor > 0 = credit, < 0 = debit. Throws on insufficient funds.
function applyWalletChange({ userId, type, deltaMinor, channel, accountNumber, reference, status, meta }) {
  const wallet = getWallet(userId);
  if (!wallet) throw Object.assign(new Error('Wallet not found'), { code: 404 });
  const before = wallet.available_minor;
  const after = before + deltaMinor;
  if (after < 0) throw Object.assign(new Error('Insufficient balance'), { code: 400, bizCode: 40002 });
  const ref = reference || newRef(type === 'DEPOSIT' ? 'DEP' : type === 'WITHDRAWAL' ? 'WIT' : 'TXN');
  const now = nowMs();
  db.prepare(`UPDATE wallets SET available_minor = ?, withdrawable_minor = ?,
    updated_at = ? WHERE user_id = ?`)
    .run(after, wallet.withdrawable_minor + deltaMinor, now, userId);
  const txId = newId();
  db.prepare(`INSERT INTO transactions
    (id, reference, user_id, type, amount_minor, fee_minor, currency, channel,
     account_number, status, balance_before_minor, balance_after_minor, meta, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 0, 'GHS', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(txId, ref, userId, type, Math.abs(deltaMinor), channel || null,
      accountNumber || null, status || 'SUCCESS', before, after,
      meta ? JSON.stringify(meta) : null, now,
      status === 'SUCCESS' ? now : null);
  return { txId, reference: ref, before, after };
}

// After any stake/wager, fold the amount into lifetime turnover and promote
// the tier when a milestone is crossed (spec 2.7). Returns the new tier info.
function addLifeWager(userId, amountMinor) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  const life = user.loyalty_life_wager_minor + amountMinor;
  const tier = tierForLifeWager(life);
  const highest = Math.max(user.loyalty_history_highest_tier, tier.tier);
  const frameApplied = tier.tier >= 1 ? 1 : user.avatar_frame_applied;
  db.prepare(`UPDATE users SET loyalty_life_wager_minor = ?, loyalty_current_tier = ?,
    loyalty_history_highest_tier = ?, avatar_frame_applied = ?,
    avatar_frame_large_url = ?, avatar_frame_small_url = ? WHERE id = ?`)
    .run(life, tier.tier, highest, frameApplied,
      frameApplied ? `common/avatar/frame/tier${tier.tier}-large.png` : user.avatar_frame_large_url,
      frameApplied ? `common/avatar/frame/tier${tier.tier}-small.png` : user.avatar_frame_small_url,
      userId);
  return { tier: tier.tier, tierName: tier.name, lifeWager: toMajor(life), promoted: tier.tier > user.loyalty_current_tier };
}

function publicUser(user) {
  return {
    id: user.id,
    phone: user.phone,
    phoneCountryCode: user.phone_country_code,
    phoneNumberE164: user.phone_e164,
    firstName: user.first_name,
    lastName: user.last_name,
    accountName: `${user.first_name || ''} ${user.last_name || ''}`.trim(),
    email: user.email,
    birthday: user.birthday,
    avatar: user.avatar,
    avatarFrame: {
      frameApplied: !!user.avatar_frame_applied,
      largeUrl: user.avatar_frame_large_url,
      smallUrl: user.avatar_frame_small_url,
    },
    theme: user.theme,
    nicknameVerified: !!user.nickname_verified,
    loyaltyCurrentTier: user.loyalty_current_tier,
    loyaltyHistoryHighestTier: user.loyalty_history_highest_tier,
    loyaltyLifeWager: toMajor(user.loyalty_life_wager_minor),
    status: user.status,
    createTime: user.create_time,
    lastLoginTime: user.last_login_time,
  };
}

module.exports = { getWallet, walletView, applyWalletChange, addLifeWager, publicUser, atomic };
