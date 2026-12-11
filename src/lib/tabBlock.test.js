// src/lib/tabBlock.test.js
import { describe, it, expect } from 'vitest'
import { autoBlockLabel, TAB_BLOCK_NOTICES } from './tabBlock'

describe('autoBlockLabel', () => {
  it('names the day an automatic block was made and says how it lifts', () => {
    const member = { tab_blocked: true, tab_block_auto: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' }
    expect(autoBlockLabel(member)).toBe('Blocked automatically on 10 Dec — lifts when the tab is paid')
  })

  it('leaves the day out when it is not known', () => {
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: true, tab_blocked_at: null }))
      .toBe('Blocked automatically — lifts when the tab is paid')
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: true, tab_blocked_at: 'not a date' }))
      .toBe('Blocked automatically — lifts when the tab is paid')
  })

  it('is null for a block staff set by hand, so callers keep their own wording', () => {
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-01T20:00:00.000Z' })).toBeNull()
    // A row from a database (or a cached row) without the column yet.
    expect(autoBlockLabel({ tab_blocked: true })).toBeNull()
  })

  it('is null when the tab is not blocked, or there is no member', () => {
    expect(autoBlockLabel({ tab_blocked: false, tab_block_auto: true })).toBeNull()
    expect(autoBlockLabel(null)).toBeNull()
    expect(autoBlockLabel(undefined)).toBeNull()
  })
})

describe('TAB_BLOCK_NOTICES', () => {
  it('has the two messages staff see after a payment clears a blocked tab', () => {
    expect(TAB_BLOCK_NOTICES.lifted).toEqual({ message: 'Tab paid — block lifted', type: 'success' })
    expect(TAB_BLOCK_NOTICES.still_blocked).toEqual({
      message: 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.',
      type: 'error',
    })
  })
})
