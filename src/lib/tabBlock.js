// src/lib/tabBlock.js
//
// Wording for tab blocks. Pure: no database client, so any component can
// use it and its tests need no mocks.
//
// Two kinds of block (members.tab_block_auto):
//   automatic  made by the system (the one-off block of 10 December 2026).
//              Lifts itself, in the database, the moment the tab is paid
//              in full.
//   manual     set by a member of staff. Stays until Admin or Nikki lifts
//              it, even after the tab is paid.

/**
 * The line shown for an AUTOMATIC block, or null for anything else (not
 * blocked, or blocked by staff), so callers keep their existing wording:
 *   autoBlockLabel(member) ?? 'Tab blocked'
 */
export function autoBlockLabel(member) {
  if (!member?.tab_blocked || !member?.tab_block_auto) return null
  const at = member.tab_blocked_at ? new Date(member.tab_blocked_at) : null
  const day = at && !Number.isNaN(at.getTime())
    ? at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' })
    : null
  return `Blocked automatically${day ? ` on ${day}` : ''} — lifts when the tab is paid`
}

/**
 * What to tell staff after a payment cleared a blocked tab, keyed by the
 * answer from tabBlockAfterPayment (lib/tabs.js). `type` is the toast type.
 * "still_blocked" is the red toast on purpose: the customer has just paid
 * and will assume they can use the tab again.
 */
export const TAB_BLOCK_NOTICES = {
  lifted: { message: 'Tab paid — block lifted', type: 'success' },
  still_blocked: { message: 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.', type: 'error' },
}
