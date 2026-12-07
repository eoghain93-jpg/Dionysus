// src/lib/tabs.test.js
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./supabase', async () => {
  const { createSupabaseMock } = await import('../test/supabaseQueryMock')
  return { supabase: createSupabaseMock() }
})
vi.mock('./db', () => ({
  db: {
    pendingOrders: { toArray: vi.fn() },
    members: { get: vi.fn(), put: vi.fn() },
  },
}))
import { supabase } from './supabase'
import { db } from './db'
import {
  canUnblockTabs,
  fetchOpenTabs, fetchTabOrders, adjustTabBalance, removeOrderFromTab, applyTabDelta,
  tabStanding, fetchTabAges, setTabBlocked, isTabBlocked, TAB_OVERDUE_DAYS, tabBlockAfterPayment,
  fetchTabStanding, queuedTabTotal, bumpCachedTabBalance, setTabLimit,
} from './tabs'

beforeEach(() => {
  supabase.__reset()
  db.pendingOrders.toArray.mockReset().mockResolvedValue([])
  db.members.get.mockReset().mockResolvedValue(undefined)
  db.members.put.mockReset().mockResolvedValue(undefined)
})

describe('fetchOpenTabs', () => {
  it('asks for tabs with money owing OR blocked, ordered by balance desc', async () => {
    const members = [
      { id: 'm1', name: 'Alice', tab_balance: 15.50, membership_number: 'M0001' },
      { id: 'm2', name: 'Bob', tab_balance: 8.00, membership_number: 'M0002' },
    ]
    supabase.__configure({ members: { data: members } })

    const result = await fetchOpenTabs()
    const chain = supabase.__chain('members')
    expect(supabase.from).toHaveBeenCalledWith('members')
    expect(chain.or).toHaveBeenCalledWith('tab_balance.gt.0,tab_blocked.eq.true')
    expect(chain.gt).not.toHaveBeenCalled()
    expect(chain.order).toHaveBeenCalledWith('tab_balance', { ascending: false })
    expect(result.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(result[0]).toMatchObject({ name: 'Alice', tab_balance: 15.50 })
  })

  it('keeps a blocked tab that has been paid off, and says which blocks are automatic', async () => {
    supabase.__configure({
      members: {
        data: [
          { id: 'm1', name: 'Alice', tab_balance: 15.50, tab_blocked: true, tab_block_auto: true },
          { id: 'm2', name: 'Bob', tab_balance: 0, tab_blocked: true, tab_block_auto: false },
          { id: 'm3', name: 'Cara', tab_balance: 4.00 },
        ],
      },
    })

    const result = await fetchOpenTabs()
    expect(result.map(m => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(result[0]).toMatchObject({ tab_blocked: true, tab_block_auto: true })
    expect(result[1]).toMatchObject({ tab_balance: 0, tab_blocked: true, tab_block_auto: false })
    // A database without the column yet: never undefined.
    expect(result[2]).toMatchObject({ tab_blocked: false, tab_block_auto: false })
  })

  it('adds how long each tab has gone unpaid and whether it is blocked', async () => {
    const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString()
    supabase.__configure({
      members: {
        data: [
          { id: 'm1', name: 'Alice', tab_balance: 15.50, tab_blocked: true },
          { id: 'm2', name: 'Bob', tab_balance: 8.00 },
        ],
      },
    })
    supabase.rpc.mockResolvedValue({
      data: [
        { member_id: 'm1', unpaid_since: daysAgo(30), last_paid_at: daysAgo(30) },
        { member_id: 'm2', unpaid_since: daysAgo(3), last_paid_at: null },
      ],
      error: null,
    })

    const result = await fetchOpenTabs()
    expect(supabase.rpc).toHaveBeenCalledWith('open_tab_ages', { p_member_id: null })
    expect(result[0]).toMatchObject({ id: 'm1', days: 30, overdue: true, tab_blocked: true })
    expect(result[1]).toMatchObject({ id: 'm2', days: 3, overdue: false, tab_blocked: false })
  })

  it('still returns the tabs when the age lookup fails', async () => {
    supabase.__configure({ members: { data: [{ id: 'm1', name: 'Alice', tab_balance: 15.50 }] } })
    supabase.rpc.mockResolvedValue({ data: null, error: { message: 'function not found' } })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await fetchOpenTabs()
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ id: 'm1', days: null, overdue: false })
  })

  it('returns empty array when no open tabs', async () => {
    supabase.__configure({ members: { data: [] } })
    expect(await fetchOpenTabs()).toEqual([])
  })

  it('throws on error', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'DB error' } } })
    await expect(fetchOpenTabs()).rejects.toThrow('DB error')
  })
})

describe('fetchTabOrders', () => {
  // The function makes TWO calls: from('members').select(last_settled_at)
  // then from('orders').select(...).eq().eq().neq().or(rung or recorded after since).order().
  function setupMocks({ lastSettledAt = null, orders = [], ordersError = null, memberError = null } = {}) {
    supabase.__configure({
      members: { data: memberError ? null : { last_settled_at: lastSettledAt }, error: memberError },
      orders: { data: ordersError ? null : orders, error: ordersError },
    })
  }

  it('fetches orders for a member filtered by tab payment method', async () => {
    const orders = [
      {
        id: 'o1',
        created_at: '2026-03-30T20:00:00Z',
        total_amount: 15.50,
        order_items: [
          { id: 'oi1', product_id: 'p1', quantity: 2, unit_price: 5.50, products: { name: 'Guinness' } },
        ],
      },
    ]
    setupMocks({ orders })

    const result = await fetchTabOrders('m1')
    const ordersChain = supabase.__chain('orders')
    expect(supabase.from).toHaveBeenCalledWith('members')
    expect(supabase.from).toHaveBeenCalledWith('orders')
    expect(ordersChain.eq).toHaveBeenCalledWith('member_id', 'm1')
    expect(ordersChain.eq).toHaveBeenCalledWith('payment_method', 'tab')
    expect(ordersChain.neq).toHaveBeenCalledWith('status', 'voided')
    expect(ordersChain.order).toHaveBeenCalledWith('created_at', { ascending: false })
    expect(result).toEqual(orders.map(o => ({ ...o, recorded_late: false })))
  })

  it('lists drinks rung OR recorded after last_settled_at', async () => {
    const since = '2026-04-15T10:00:00Z'
    setupMocks({ lastSettledAt: since })
    await fetchTabOrders('m1')
    expect(supabase.__chain('orders').or).toHaveBeenCalledWith(
      `created_at.gt."${since}",recorded_at.gt."${since}"`
    )
  })

  it('uses epoch as fallback when last_settled_at is null', async () => {
    setupMocks({ lastSettledAt: null })
    await fetchTabOrders('m1')
    expect(supabase.__chain('orders').or).toHaveBeenCalledWith(
      'created_at.gt."1970-01-01",recorded_at.gt."1970-01-01"'
    )
  })

  it('flags a drink that reached the database long after it was rung', async () => {
    // 23 Nov: an 18 Nov drink was replayed from the till's offline queue
    setupMocks({
      lastSettledAt: '2026-11-21T16:14:40Z',
      orders: [
        { id: 'late', created_at: '2026-11-18T16:33:26Z', recorded_at: '2026-11-23T16:49:27Z', order_items: [] },
        { id: 'ontime', created_at: '2026-11-25T14:08:47Z', recorded_at: '2026-11-25T14:08:48Z', order_items: [] },
        { id: 'old', created_at: '2026-11-25T14:53:12Z', recorded_at: null, order_items: [] },
      ],
    })
    const result = await fetchTabOrders('m1')
    expect(result.map(o => [o.id, o.recorded_late])).toEqual([['late', true], ['ontime', false], ['old', false]])
  })

  it('falls back to rung-time only on a database without recorded_at', async () => {
    const since = '2026-04-15T10:00:00Z'
    supabase.__configure({
      members: { data: { last_settled_at: since } },
      orders: [
        { data: null, error: { code: '42703', message: 'column orders.recorded_at does not exist' } },
        { data: [{ id: 'o1', created_at: '2026-04-16T10:00:00Z', order_items: [] }], error: null },
      ],
    })
    const result = await fetchTabOrders('m1')
    expect(supabase.__chain('orders', 1).gt).toHaveBeenCalledWith('created_at', since)
    expect(result).toEqual([{ id: 'o1', created_at: '2026-04-16T10:00:00Z', order_items: [], recorded_late: false }])
  })

  it('returns empty array when member has no tab orders', async () => {
    setupMocks({ orders: [] })
    expect(await fetchTabOrders('m1')).toEqual([])
  })

  it('throws on error', async () => {
    setupMocks({ ordersError: { message: 'DB error' } })
    await expect(fetchTabOrders('m1')).rejects.toThrow('DB error')
  })
})

describe('applyTabDelta', () => {
  it('calls the adjust_tab_balance RPC and returns the new balance as a number', async () => {
    supabase.rpc.mockResolvedValue({ data: '12.50', error: null })
    const result = await applyTabDelta('member-1', -5)
    expect(supabase.rpc).toHaveBeenCalledWith('adjust_tab_balance', {
      p_member_id: 'member-1',
      p_delta: -5,
    })
    expect(result).toBe(12.50)
  })

  it('throws when the RPC returns an error', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { message: 'member not found' } })
    await expect(applyTabDelta('member-1', -5)).rejects.toThrow('member not found')
  })
})

describe('adjustTabBalance', () => {
  it('inserts a tab_adjustments audit row and applies the delta via the RPC', async () => {
    supabase.__configure({ tab_adjustments: { error: null } })
    supabase.rpc.mockResolvedValue({ data: 15, error: null })

    await adjustTabBalance('member-1', -5, 'wrote off error', 'staff-1')

    expect(supabase.__chain('tab_adjustments').insert).toHaveBeenCalledWith({
      member_id: 'member-1',
      amount: -5,
      reason: 'wrote off error',
      staff_id: 'staff-1',
    })
    expect(supabase.rpc).toHaveBeenCalledWith('adjust_tab_balance', {
      p_member_id: 'member-1',
      p_delta: -5,
    })
  })

  it('throws if adjustment insert fails (and does not touch the balance)', async () => {
    supabase.__configure({
      tab_adjustments: { error: { message: 'db error' } },
    })
    await expect(adjustTabBalance('m1', -5, 'reason', 's1')).rejects.toThrow('db error')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe('removeOrderFromTab', () => {
  const OPEN_TAB_ORDER = { data: { status: 'paid', payment_method: 'tab', created_at: '2026-11-16T13:48:58Z' } }

  it('refuses to remove a drink from a tab that has since been paid off, writing nothing', async () => {
    // 16 Nov: tab settled at 14:48, a stale Tabs page then removed a 13:48 drink
    supabase.__configure({
      orders: [OPEN_TAB_ORDER],
      members: { data: { last_settled_at: '2026-11-16T14:48:35Z' } },
    })

    await expect(removeOrderFromTab('order-1', 'member-1', 5)).rejects.toThrow(/already been paid off/)
    expect(supabase.from).not.toHaveBeenCalledWith('stock_movements')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('lets a drink come off when it only reached the database after the settlement', async () => {
    // Rung 18 Nov, tab paid off 21 Nov, replayed from the offline queue 23 Nov
    supabase.__configure({
      order_items: { data: [{ product_id: 'prod-a', quantity: 1 }] },
      stock_movements: { error: null },
      orders: [
        { data: { status: 'paid', payment_method: 'tab', created_at: '2026-11-18T16:33:26Z', recorded_at: '2026-11-23T16:49:27Z' } },
        { error: null },
      ],
      members: { data: { last_settled_at: '2026-11-21T16:14:40Z' } },
      staff_drink_credits: { error: null },
    })
    supabase.rpc.mockResolvedValue({ data: 0, error: null })

    await removeOrderFromTab('order-1', 'member-1', 5.4)

    expect(supabase.__chain('orders', 1).update).toHaveBeenCalledWith({ status: 'voided' })
    expect(supabase.rpc).toHaveBeenCalledWith('adjust_tab_balance', { p_member_id: 'member-1', p_delta: -5.4 })
  })

  it('refuses when the order is already voided (removed on the other till)', async () => {
    supabase.__configure({
      orders: [{ data: { status: 'voided', payment_method: 'tab', created_at: '2026-11-16T13:48:58Z' } }],
      members: { data: { last_settled_at: null } },
    })

    await expect(removeOrderFromTab('order-1', 'member-1', 5)).rejects.toThrow(/no longer on the tab/)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('voids the order, restocks line items, and deducts from tab balance atomically', async () => {
    supabase.__configure({
      order_items: {
        data: [
          { product_id: 'prod-a', quantity: 2 },
          { product_id: 'prod-b', quantity: 1 },
        ],
      },
      stock_movements: { error: null },
      orders: [OPEN_TAB_ORDER, { error: null }],
      members: { data: { last_settled_at: '2026-11-16T12:00:00Z' } },
    })
    supabase.rpc.mockResolvedValue({ data: 4.5, error: null })

    await removeOrderFromTab('order-1', 'member-1', 15.50)

    // Voids the order
    expect(supabase.__chain('orders', 1).update).toHaveBeenCalledWith({ status: 'voided' })
    // Inserts restock movements (DB trigger handles stock_quantity update)
    expect(supabase.__chain('stock_movements').insert).toHaveBeenCalledWith([
      expect.objectContaining({ product_id: 'prod-a', type: 'restock', quantity: 2 }),
      expect.objectContaining({ product_id: 'prod-b', type: 'restock', quantity: 1 }),
    ])
    // Deducts the order total via the atomic RPC, not read-modify-write
    expect(supabase.rpc).toHaveBeenCalledWith('adjust_tab_balance', {
      p_member_id: 'member-1',
      p_delta: -15.50,
    })
  })

  it('does not restock staff-credit lines and cancels their banked credits', async () => {
    supabase.__configure({
      order_items: {
        data: [
          { product_id: 'prod-a', quantity: 1, staff_credit_for: null },
          // "One for staff" line: no sale movement was ever written for it,
          // so restocking it on void would inflate stock.
          { product_id: 'prod-b', quantity: 1, staff_credit_for: 'staff-1' },
        ],
      },
      stock_movements: { error: null },
      orders: [OPEN_TAB_ORDER, { error: null }],
      members: { data: { last_settled_at: null } },
      staff_drink_credits: { error: null },
    })
    supabase.rpc.mockResolvedValue({ data: 4.5, error: null })

    await removeOrderFromTab('order-1', 'member-1', 15.50)

    expect(supabase.__chain('stock_movements').insert).toHaveBeenCalledWith([
      expect.objectContaining({ product_id: 'prod-a', type: 'restock', quantity: 1 }),
    ])
    // The banked (unredeemed) credits from this order are withdrawn
    const creditsChain = supabase.__chain('staff_drink_credits')
    expect(creditsChain.update).toHaveBeenCalledWith({ status: 'cancelled' })
    expect(creditsChain.eq).toHaveBeenCalledWith('order_id', 'order-1')
    expect(creditsChain.eq).toHaveBeenCalledWith('status', 'banked')
  })
})

describe('tabStanding', () => {
  const now = new Date('2026-11-22T12:00:00Z')

  it('counts whole days since the last payment', () => {
    expect(tabStanding('2026-11-19T13:00:00Z', now)).toEqual({ days: 2, overdue: false })
  })

  it('is overdue from the threshold day onwards', () => {
    const at = d => new Date(now.getTime() - d * 86400000).toISOString()
    expect(tabStanding(at(TAB_OVERDUE_DAYS - 1), now).overdue).toBe(false)
    expect(tabStanding(at(TAB_OVERDUE_DAYS), now)).toEqual({ days: TAB_OVERDUE_DAYS, overdue: true })
  })

  it('is never overdue when the age is unknown', () => {
    expect(tabStanding(null, now)).toEqual({ days: null, overdue: false })
  })
})

describe('fetchTabAges', () => {
  it('looks up a single member and keys the result by member id', async () => {
    supabase.rpc.mockResolvedValue({
      data: [{ member_id: 'm1', unpaid_since: '2020-01-01T00:00:00Z', last_paid_at: null }],
      error: null,
    })
    const ages = await fetchTabAges('m1')
    expect(supabase.rpc).toHaveBeenCalledWith('open_tab_ages', { p_member_id: 'm1' })
    expect(ages.m1.overdue).toBe(true)
    expect(ages.m1.last_paid_at).toBeNull()
  })

  it('throws on error', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { message: 'nope' } })
    await expect(fetchTabAges()).rejects.toThrow('nope')
  })
})

describe('setTabBlocked', () => {
  it('blocks the tab and records who did it', async () => {
    await setTabBlocked('m1', true, 'staff-1')
    const chain = supabase.__chain('members')
    expect(chain.update).toHaveBeenCalledWith({
      tab_blocked: true,
      tab_blocked_at: expect.any(String),
      tab_blocked_by: 'staff-1',
    })
    expect(chain.eq).toHaveBeenCalledWith('id', 'm1')
  })

  it('unblocks through the unblock_tab RPC, which checks who may', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: null })
    await setTabBlocked('m1', false, 'staff-1')
    expect(supabase.rpc).toHaveBeenCalledWith('unblock_tab', { p_member_id: 'm1' })
    expect(supabase.__chain('members')).toBeUndefined()
  })

  it('passes on a refused unblock', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'Only Admin or Nikki can unblock a tab' } })
    await expect(setTabBlocked('m1', false)).rejects.toThrow('Only Admin or Nikki')
  })

  it('throws on error', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'denied' } } })
    await expect(setTabBlocked('m1', true)).rejects.toThrow('denied')
  })
})

describe('isTabBlocked', () => {
  it('returns the live flag', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true } } })
    expect(await isTabBlocked('m1')).toBe(true)
  })

  it('does not block the sale when the lookup fails', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await isTabBlocked('m1')).toBe(false)
  })
})

describe('tabBlockAfterPayment', () => {
  const blocked = { id: 'm1', name: 'Alice', tab_blocked: true }

  it('says the block lifted when the database no longer has the tab blocked', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBe('lifted')
    const chain = supabase.__chain('members')
    // NOT the bare 'tab_blocked' isTabBlocked asks for: the service worker
    // caches Supabase GETs by URL, and a stale answer to that request must
    // never be served for this one.
    expect(chain.select).toHaveBeenCalledWith('tab_blocked, tab_balance')
    expect(chain.eq).toHaveBeenCalledWith('id', 'm1')
  })

  it('says the tab is still blocked when a block set by staff remains', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBe('still_blocked')
  })

  it('has nothing to say, and asks nothing, when the tab was not blocked', async () => {
    expect(await tabBlockAfterPayment({ id: 'm1', tab_blocked: false }, 0)).toBeNull()
    expect(await tabBlockAfterPayment(null, 0)).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('has nothing to say after a part payment, or when the new balance is unknown', async () => {
    expect(await tabBlockAfterPayment(blocked, 12.5)).toBeNull()
    expect(await tabBlockAfterPayment(blocked, undefined)).toBeNull()
    expect(await tabBlockAfterPayment(blocked, NaN)).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('says nothing rather than guess when the lookup fails', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBeNull()
  })

  it('gives up rather than hold up the receipt when the lookup stalls', async () => {
    vi.useFakeTimers()
    try {
      // A request that never answers.
      supabase.from.mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => new Promise(() => {}) }) }) })
      const answer = tabBlockAfterPayment(blocked, 0)
      await vi.advanceTimersByTimeAsync(3000)
      expect(await answer).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('canUnblockTabs', () => {
  it('reads the staff member\'s permission', async () => {
    supabase.__configure({ members: { data: { can_unblock_tabs: true } } })
    expect(await canUnblockTabs('s1')).toBe(true)
    expect(supabase.__chain('members').eq).toHaveBeenCalledWith('id', 's1')
  })

  it('is false with no one signed in or on error', async () => {
    expect(await canUnblockTabs(null)).toBe(false)
    supabase.__configure({ members: { data: null, error: { message: 'x' } } })
    expect(await canUnblockTabs('s1')).toBe(false)
  })
})

describe('fetchTabStanding', () => {
  it('reads the block, the balance and the limit in one go, as numbers', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false, tab_balance: '12.50', tab_limit: '50.00' } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: false, tab_balance: 12.5, tab_limit: 50 })
    const chain = supabase.__chain('members')
    expect(chain.select).toHaveBeenCalledWith('tab_blocked, tab_balance, tab_limit')
    expect(chain.eq).toHaveBeenCalledWith('id', 'm1')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('answers null for the limit when the member has none', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true, tab_balance: 0, tab_limit: null } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: true, tab_balance: 0, tab_limit: null })
  })

  it('keeps a limit of zero as a limit', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false, tab_balance: 0, tab_limit: 0 } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: false, tab_balance: 0, tab_limit: 0 })
  })

  it('falls back to the block alone on a database that has no tab_limit column yet', async () => {
    supabase.__configure({
      members: [
        { data: null, error: { code: '42703', message: 'column members.tab_limit does not exist' } },
        { data: { tab_blocked: true, tab_balance: 3 } },
      ],
    })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: true, tab_balance: 3, tab_limit: null })
    // Not 'tab_blocked, tab_balance': that exact request is tabBlockAfterPayment's.
    expect(supabase.__chain('members', 1).select).toHaveBeenCalledWith('tab_balance, tab_blocked')
  })

  it('answers null when the read fails, so the caller can use the row it already has', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await fetchTabStanding('m1')).toBeNull()
  })

  it('never throws', async () => {
    supabase.from.mockImplementationOnce(() => { throw new Error('boom') })
    expect(await fetchTabStanding('m1')).toBeNull()
  })
})

describe('queuedTabTotal', () => {
  it('adds up this till\'s unsent TAB sales for that member only, in pence', async () => {
    db.pendingOrders.toArray.mockResolvedValue([
      { localId: 1, order: { member_id: 'm1', payment_method: 'tab', total_amount: 0.1 }, items: [] },
      { localId: 2, order: { member_id: 'm1', payment_method: 'tab', total_amount: 0.2 }, items: [] },
      { localId: 3, order: { member_id: 'm1', payment_method: 'card', total_amount: 9 }, items: [] },
      { localId: 4, order: { member_id: 'm2', payment_method: 'tab', total_amount: 7 }, items: [] },
      { localId: 5, order: { member_id: null, payment_method: 'cash', total_amount: 3 }, items: [] },
    ])
    expect(await queuedTabTotal('m1')).toBe(0.3)
  })

  it('is zero when nothing is queued', async () => {
    expect(await queuedTabTotal('m1')).toBe(0)
  })

  it('is zero, and does not throw, when the queue cannot be read', async () => {
    db.pendingOrders.toArray.mockRejectedValue(new Error('no IndexedDB'))
    expect(await queuedTabTotal('m1')).toBe(0)
  })
})

describe('bumpCachedTabBalance', () => {
  it('adds the sale to the cached balance, leaving the rest of the row alone', async () => {
    db.members.get.mockResolvedValue({ id: 'm1', name: 'Alice', tab_balance: 10.1, tab_limit: 30 })
    await bumpCachedTabBalance('m1', 0.2)
    expect(db.members.get).toHaveBeenCalledWith('m1')
    expect(db.members.put).toHaveBeenCalledWith({ id: 'm1', name: 'Alice', tab_balance: 10.3, tab_limit: 30 })
  })

  it('does nothing for a member this till has not cached', async () => {
    await bumpCachedTabBalance('m1', 5)
    expect(db.members.put).not.toHaveBeenCalled()
  })

  it('never throws', async () => {
    db.members.get.mockRejectedValue(new Error('no IndexedDB'))
    await expect(bumpCachedTabBalance('m1', 5)).resolves.toBeUndefined()
  })
})

describe('setTabLimit', () => {
  it('sets a limit through the set_tab_limit RPC, which checks who may', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: null })
    await setTabLimit('m1', 50)
    expect(supabase.rpc).toHaveBeenCalledWith('set_tab_limit', { p_member_id: 'm1', p_limit: 50 })
    expect(supabase.__chain('members')).toBeUndefined()
  })

  it('removes a limit by sending null', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: null })
    await setTabLimit('m1', null)
    expect(supabase.rpc).toHaveBeenCalledWith('set_tab_limit', { p_member_id: 'm1', p_limit: null })
  })

  it('passes on a refusal', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'Only Admin or Nikki can set a tab limit' } })
    await expect(setTabLimit('m1', 50)).rejects.toThrow('Only Admin or Nikki')
  })
})
