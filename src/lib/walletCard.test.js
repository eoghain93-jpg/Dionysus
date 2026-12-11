// The wallet card's contents (supabase/functions/_shared/walletCard.js) are
// plain JavaScript shared with the edge functions, tested here because this
// is the test runner the repo has.
import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import {
  googleClass, googleObject, stripFile, rewardLine, levelLine, CLASS_SUFFIX, LEVEL_LABELS,
} from '../../supabase/functions/_shared/walletCard.js'
import { STATUS_LABELS } from './loyalty'

const member = { id: 'aaaa-bbbb', name: 'Sam Carter', membership_number: 'M-01482', membership_tier: 'member', tab_balance: 12.4 }
const standing = {
  eligible: true, status: 'local', stamps: 7, stamps_per_card: 10, to_go: 3, min_spend: 5, reward_max_value: 7,
  rewards_available: 0, rewards_pending: 0, next_expiry: null, visits_in_window: 44, next_status: 'legend',
  next_status_visits: 60, status_at_risk: false, keep_visits_needed: null, keep_by: null, tab_limit: null,
}
const modules = card => Object.fromEntries(card.textModulesData.map(m => [m.id, m.body]))

describe('wallet card', () => {
  it('names the same levels as the till', () => {
    expect(LEVEL_LABELS).toEqual(STATUS_LABELS)
  })

  it('has a strip picture on disk for every level and stamp count, and for a reward', () => {
    for (const status of Object.keys(LEVEL_LABELS)) {
      for (let stamps = 0; stamps <= 10; stamps++) {
        expect(existsSync(`public/wallet/${stripFile({ status, stamps, rewards_available: 0 })}`)).toBe(true)
      }
      expect(existsSync(`public/wallet/${stripFile({ status, stamps: 3, rewards_available: 1 })}`)).toBe(true)
    }
  })

  it('picks the strip for the level and stamps, and the reward strip while a drink is waiting', () => {
    expect(stripFile(standing)).toBe('strip-local-7.png')
    expect(stripFile({ ...standing, rewards_available: 1 })).toBe('strip-local-reward.png')
    expect(stripFile({ ...standing, status: 'nonsense', stamps: 99 })).toBe('strip-member-10.png')
  })

  it('says what the card is working towards', () => {
    expect(rewardLine(standing)).toBe('3 more visits to a drink on us')
    expect(rewardLine({ ...standing, to_go: 1 })).toBe('1 more visit to a drink on us')
    expect(rewardLine({ ...standing, rewards_pending: 1 })).toMatch(/ready from tomorrow/)
    expect(rewardLine({ ...standing, rewards_available: 1, next_expiry: '2027-02-08' })).toBe('A drink on us is ready, use by 8 Feb')
  })

  it('says what the next level takes, or what keeps this one', () => {
    expect(levelLine(standing)).toBe('16 more visits to Legend')
    expect(levelLine({ ...standing, status: 'legend', next_status: null, next_status_visits: null })).toBe('Top level. Keep it up')
    expect(levelLine({ ...standing, status_at_risk: true, keep_visits_needed: 3, keep_by: '2027-01-09' }))
      .toBe('3 more visits by 9 Jan to stay a Local')
  })

  it("builds the member's card: stamps, level, tab, strip and their number as a QR code", () => {
    const card = googleObject({ issuerId: '123', member, loyalty: standing })
    expect(card.id).toBe('123.aaaa-bbbb-v2')
    expect(card.classId).toBe(`123.${CLASS_SUFFIX}`)
    expect(card.header.defaultValue.value).toBe('Sam Carter')
    expect(card.subheader.defaultValue.value).toBe('Local · M-01482')
    expect(card.barcode).toMatchObject({ type: 'QR_CODE', value: 'M-01482' })
    expect(card.hexBackgroundColor).toBe('#121314')
    expect(card.logo).toBeUndefined()
    expect(card.heroImage.sourceUri.uri).toBe('https://club-epos.vercel.app/wallet/strip-local-7.png')
    expect(modules(card)).toMatchObject({ stamps: '7 of 10', level: 'Local', tab: '£12.40' })
    expect(modules(card).tablimit).toBeUndefined()
  })

  it('shows the tab limit once levels set one', () => {
    expect(modules(googleObject({ issuerId: '123', member, loyalty: { ...standing, tab_limit: 150 } })).tablimit).toBe('£150.00')
  })

  it('is a plain membership card for staff and when the scheme cannot be read', () => {
    for (const loyalty of [null, { eligible: false }]) {
      const card = googleObject({ issuerId: '123', member: { ...member, membership_tier: 'staff' }, loyalty })
      expect(card.heroImage).toBeUndefined()
      expect(modules(card)).toEqual({ level: 'Staff', tab: '£12.40' })
    }
  })

  it('lays the card out with rows that every card fills', () => {
    const paths = JSON.stringify(googleClass('123')).match(/textModulesData\['(\w+)'\]/g).map(p => p.match(/'(\w+)'/)[1])
    const ids = Object.keys(modules(googleObject({ issuerId: '123', member, loyalty: standing })))
    expect(paths).toEqual(['stamps', 'level', 'tab', 'reward', 'levelup'])
    for (const id of paths) expect(ids).toContain(id)
  })
})
