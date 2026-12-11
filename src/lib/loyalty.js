// Loyalty: the stamp card, status levels and rewards.
//
// The database works everything out from sales (member_loyalty); the till
// only shows it, and asks to use a reward at the moment of payment
// (redeem_loyalty_reward). See supabase/migrations/20261211120000_loyalty.sql.
//
// This file is the rules and wording, with no database in it (as
// tabLimit.js is to tabs.js); the two calls are in loyaltyApi.js.

export const STATUS_LABELS = { member: 'Member', regular: 'Regular', local: 'Local', legend: 'Legend' }

// Tile colours per status: the same four used on the members' wallet card.
export const STATUS_COLOURS = { member: '#2ED3E6', regular: '#FFC533', local: '#A98BFF', legend: '#FF6B8E' }

/** What to tell staff when a reward could not be used. */
export function rewardRefusalMessage(error) {
  if (error?.code === 'LY001') return 'No reward to use — item is back at full price, take payment again'
  if (error?.code === 'LY002') return `${error.message} — item is back at full price, take payment again`
  return 'Could not use the reward just now — item is back at full price, take payment again'
}

/**
 * Can this order line be paid for with a reward? One plain item the member
 * is buying for themselves, priced within the limit. Not a deal line (its
 * price is a share of the deal) and not a drink bought for staff.
 */
export function isRewardEligible(line, loyalty) {
  if (!line || !loyalty) return false
  if (line.reward || line.bundle_price_applied || line.staff_credit_for) return false
  return line.unit_price > 0 && line.unit_price <= Number(loyalty.reward_max_value)
}

/**
 * The nudge while a member holds their level on grace alone: "3 more
 * visits by 9 Jan to stay a Local". Empty when their level is safe.
 */
export function keepLevelNote(loyalty) {
  const needed = Number(loyalty?.keep_visits_needed)
  if (!loyalty?.status_at_risk || !(needed > 0) || !loyalty.keep_by) return ''
  const label = STATUS_LABELS[loyalty.status] ?? 'Member'
  return `${needed} more visit${needed === 1 ? '' : 's'} by ${shortDay(loyalty.keep_by)} to stay a ${label}`
}

/** "3 Dec" from a YYYY-MM-DD trading day. */
export function shortDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}
