// src/lib/tabLimit.test.js
import { describe, it, expect } from 'vitest'
import {
  hasTabLimit, tabAfterSale, wouldExceedTabLimit, isOverTabLimit, overLimitMessage, OVER_LIMIT_HINT, effectiveTabLimit,
} from './tabLimit'

describe('hasTabLimit', () => {
  it('is true for a number, including zero and a number sent as text', () => {
    expect(hasTabLimit(50)).toBe(true)
    expect(hasTabLimit(0)).toBe(true)
    expect(hasTabLimit('50.00')).toBe(true)
  })

  it('is false when there is no limit', () => {
    expect(hasTabLimit(null)).toBe(false)
    expect(hasTabLimit(undefined)).toBe(false)
    expect(hasTabLimit('')).toBe(false)
    expect(hasTabLimit('not a number')).toBe(false)
    expect(hasTabLimit(NaN)).toBe(false)
  })
})

describe('tabAfterSale', () => {
  it('adds in pence, so pounds-and-pence never drift', () => {
    expect(tabAfterSale(0.1, 0.2)).toBe(0.3)
    expect(tabAfterSale(15, 19.8)).toBe(34.8)
    expect(tabAfterSale('12.50', 7.4)).toBe(19.9)
  })

  it('treats a missing balance as nothing owed', () => {
    expect(tabAfterSale(null, 5)).toBe(5)
    expect(tabAfterSale(undefined, 5)).toBe(5)
  })
})

describe('wouldExceedTabLimit', () => {
  it('refuses a sale that would take the tab over the limit', () => {
    expect(wouldExceedTabLimit(15, 19.8, 30)).toBe(true)
    expect(wouldExceedTabLimit(29.99, 0.02, 30)).toBe(true)
  })

  it('allows a sale that lands exactly on the limit', () => {
    expect(wouldExceedTabLimit(10.2, 19.8, 30)).toBe(false)
    // 0.1 + 0.2 is 0.30000000000000004 in floating point
    expect(wouldExceedTabLimit(0.1, 0.2, 0.3)).toBe(false)
    expect(wouldExceedTabLimit(19.99, 0.01, 20)).toBe(false)
  })

  it('allows a sale under the limit', () => {
    expect(wouldExceedTabLimit(0, 5, 30)).toBe(false)
  })

  it('stops every further tab sale when the limit is below what is already owed', () => {
    expect(wouldExceedTabLimit(40, 0.01, 30)).toBe(true)
  })

  it('a limit of zero means nothing can go on the tab', () => {
    expect(wouldExceedTabLimit(0, 0.01, 0)).toBe(true)
  })

  it('never refuses when there is no limit', () => {
    expect(wouldExceedTabLimit(500, 500, null)).toBe(false)
    expect(wouldExceedTabLimit(500, 500, undefined)).toBe(false)
    expect(wouldExceedTabLimit(500, 500, '')).toBe(false)
  })

  it('reads balances and limits sent as text', () => {
    expect(wouldExceedTabLimit('15.00', 19.8, '30.00')).toBe(true)
    expect(wouldExceedTabLimit('10.20', 19.8, '30.00')).toBe(false)
  })
})

describe('isOverTabLimit', () => {
  it('is true only when the balance is already past the limit', () => {
    expect(isOverTabLimit(25, 20)).toBe(true)
    expect(isOverTabLimit(20, 20)).toBe(false)
    expect(isOverTabLimit(5, 20)).toBe(false)
    expect(isOverTabLimit(500, null)).toBe(false)
  })
})

describe('wording', () => {
  it('tells staff what the tab would reach, the limit, and what to do', () => {
    expect(overLimitMessage('Alice', 34.8, 30))
      .toBe("This would take Alice's tab to £34.80 — over their £30.00 limit. Take cash or card")
  })

  it('has the line shown under a disabled Tab button', () => {
    expect(OVER_LIMIT_HINT).toBe('Over tab limit — take cash or card')
  })
})

describe('effectiveTabLimit', () => {
  it("uses the member's own limit when one is set, even a lower one or zero", () => {
    expect(effectiveTabLimit(30, { tab_limit: 100 })).toBe(30)
    expect(effectiveTabLimit(0, { tab_limit: 100 })).toBe(0)
    expect(effectiveTabLimit('250.00', { tab_limit: 100 })).toBe(250)
  })
  it("falls back to the loyalty level's limit", () => {
    expect(effectiveTabLimit(null, { tab_limit: 150 })).toBe(150)
    expect(effectiveTabLimit(undefined, { tab_limit: '50.00' })).toBe(50)
  })
  it('is no limit when neither is set (level limits off, or loyalty not read)', () => {
    expect(effectiveTabLimit(null, { tab_limit: null })).toBeNull()
    expect(effectiveTabLimit(null, null)).toBeNull()
  })
})
