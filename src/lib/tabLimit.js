// src/lib/tabLimit.js
//
// Tab limits (members.tab_limit): the most a member's tab may reach, set
// by Admin or Nikki. No limit is stored as null. A member with no limit of
// their own can get one from their loyalty level (effectiveTabLimit).
//
// Pure: no database client and no local cache, so any component can use it
// and its tests need no mocks. The reads that feed it are in lib/tabs.js
// (fetchTabStanding, queuedTabTotal).
//
// The limit is checked by the till before a TAB SALE only. Paying a tab
// (settle, part payment, one more and settle) and undoing a payment are
// never limited.

// Whole pence. Money is never compared as floating-point pounds:
// 0.1 + 0.2 is 0.30000000000000004, which would be "over" a 0.30 limit.
const pence = amount => Math.round((Number(amount) || 0) * 100)

/** Is a limit set? null, undefined, '' and anything that is not a number mean no limit. Zero is a limit. */
export function hasTabLimit(limit) {
  return limit !== null && limit !== undefined && limit !== '' && Number.isFinite(Number(limit))
}

/**
 * The limit that applies to a member: their own (members.tab_limit, set by
 * Admin or Nikki) always wins; otherwise the limit that comes with their
 * loyalty level (member_loyalty.tab_limit, null while that is switched
 * off or when the till could not read it); otherwise none.
 */
export function effectiveTabLimit(memberLimit, loyalty) {
  if (hasTabLimit(memberLimit)) return Number(memberLimit)
  return hasTabLimit(loyalty?.tab_limit) ? Number(loyalty.tab_limit) : null
}

/** What the tab would stand at with `amount` added, in pounds, exact to the penny. */
export function tabAfterSale(balance, amount) {
  return (pence(balance) + pence(amount)) / 100
}

/**
 * Would putting `saleTotal` on a tab that stands at `balance` take it over
 * `limit`? Landing exactly on the limit is allowed. A limit below the
 * current balance refuses every further tab sale. Never true with no limit.
 */
export function wouldExceedTabLimit(balance, saleTotal, limit) {
  if (!hasTabLimit(limit)) return false
  return pence(balance) + pence(saleTotal) > pence(limit)
}

/** Is the tab already past its limit? (The "Over limit" tag.) */
export function isOverTabLimit(balance, limit) {
  return wouldExceedTabLimit(balance, 0, limit)
}

/** The toast when the till refuses a tab sale for being over the limit. */
export function overLimitMessage(name, wouldBe, limit) {
  return `This would take ${name}'s tab to £${Number(wouldBe).toFixed(2)} — over their £${Number(limit).toFixed(2)} limit. Take cash or card`
}

/** Shown under the payment buttons while Tab is disabled for the limit. */
export const OVER_LIMIT_HINT = 'Over tab limit — take cash or card'
