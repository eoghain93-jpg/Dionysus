import { describe, it, expect } from 'vitest'
import { STATUS_LABELS, STATUS_COLOURS, rewardRefusalMessage, isRewardEligible, keepLevelNote, shortDay } from './loyalty'

describe('status levels', () => {
  it('names and colours all four levels the database can answer', () => {
    for (const status of ['member', 'regular', 'local', 'legend']) {
      expect(STATUS_LABELS[status]).toBeTruthy()
      expect(STATUS_COLOURS[status]).toMatch(/^#[0-9A-F]{6}$/i)
    }
  })
})

describe('isRewardEligible', () => {
  const loyalty = { reward_max_value: 5 }
  it('takes a plain line priced within the limit', () => {
    expect(isRewardEligible({ unit_price: 4.4 }, loyalty)).toBe(true)
    expect(isRewardEligible({ unit_price: 5 }, loyalty)).toBe(true)
  })
  it('refuses a line over the limit, a free line, and one already a reward', () => {
    expect(isRewardEligible({ unit_price: 5.01 }, loyalty)).toBe(false)
    expect(isRewardEligible({ unit_price: 0 }, loyalty)).toBe(false)
    expect(isRewardEligible({ unit_price: 4, reward: true }, loyalty)).toBe(false)
  })
  it('refuses deal lines and drinks bought for staff', () => {
    expect(isRewardEligible({ unit_price: 4, bundle_price_applied: true }, loyalty)).toBe(false)
    expect(isRewardEligible({ unit_price: 4, staff_credit_for: 'x' }, loyalty)).toBe(false)
  })
  it('uses the higher limit a Local or Legend is given', () => {
    expect(isRewardEligible({ unit_price: 6.5 }, { reward_max_value: 7 })).toBe(true)
  })
  it('is false with no line or no loyalty', () => {
    expect(isRewardEligible(null, loyalty)).toBe(false)
    expect(isRewardEligible({ unit_price: 4 }, null)).toBe(false)
  })
})

describe('keepLevelNote', () => {
  it('says how many visits keep the level, and by when', () => {
    expect(keepLevelNote({ status: 'local', status_at_risk: true, keep_visits_needed: 3, keep_by: '2027-01-09' }))
      .toBe('3 more visits by 9 Jan to stay a Local')
    expect(keepLevelNote({ status: 'regular', status_at_risk: true, keep_visits_needed: 1, keep_by: '2027-01-09' }))
      .toBe('1 more visit by 9 Jan to stay a Regular')
  })
  it('is empty when the level is safe or nothing is known', () => {
    expect(keepLevelNote({ status: 'local', status_at_risk: false, keep_visits_needed: null, keep_by: null })).toBe('')
    expect(keepLevelNote(null)).toBe('')
  })
})

describe('wording', () => {
  it('tells staff the item is back at full price when a reward is refused', () => {
    expect(rewardRefusalMessage({ code: 'LY001' })).toMatch(/No reward to use.*full price/)
    expect(rewardRefusalMessage({ code: 'LY002', message: 'A reward covers one item up to £5.00' })).toMatch(/up to £5.00.*full price/)
    expect(rewardRefusalMessage(new Error('network'))).toMatch(/Could not use the reward.*full price/)
  })
  it('writes a trading day as day and month', () => {
    expect(shortDay('2026-12-03')).toBe('3 Dec')
    expect(shortDay('nonsense')).toBe('')
  })
})
