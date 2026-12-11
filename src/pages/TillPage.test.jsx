import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import TillPage from './TillPage'
import { useTillStore } from '../stores/tillStore'
import { useSessionStore } from '../stores/sessionStore'
import { useToastStore } from '../hooks/useToast'
import { saveOrder } from '../lib/orders'
import { findMemberByNumber, settleTab } from '../lib/members'
import { tabBlockAfterPayment, fetchTabStanding, queuedTabTotal, bumpCachedTabBalance } from '../lib/tabs'
import { useSyncStore } from '../stores/syncStore'
import { printReceipt, getPrinterIp } from '../lib/starPrinter'
import { logEvent } from '../lib/audit/log'

vi.mock('../lib/audit/log', () => ({ logEvent: vi.fn() }))
vi.mock('../lib/products', () => ({ fetchProducts: vi.fn().mockResolvedValue([]) }))
vi.mock('../lib/promotions', () => ({ fetchActivePromotions: vi.fn().mockResolvedValue([]) }))
vi.mock('../lib/orders', () => ({
  newOrderId: vi.fn(() => 'order-0001'),
  saveOrder: vi.fn(),
}))
vi.mock('../lib/till', () => ({ getTillId: vi.fn(() => 'till-1') }))
vi.mock('../lib/tabs', () => ({
  fetchTabAges: vi.fn().mockResolvedValue({}),
  fetchTabStanding: vi.fn().mockResolvedValue(null),
  queuedTabTotal: vi.fn().mockResolvedValue(0),
  bumpCachedTabBalance: vi.fn().mockResolvedValue(undefined),
  tabBlockAfterPayment: vi.fn().mockResolvedValue(null),
}))
vi.mock('../lib/starPrinter', () => ({
  printReceipt: vi.fn(),
  getPrinterIp: vi.fn(),
}))
vi.mock('../lib/favourites', () => ({
  fetchPopularProductIds: vi.fn().mockResolvedValue([]),
  fetchMemberUsual: vi.fn().mockResolvedValue([]),
}))
vi.mock('../lib/loyaltyApi', () => ({
  fetchMemberLoyalty: vi.fn().mockResolvedValue(null),
  redeemLoyaltyReward: vi.fn(),
  syncWalletCard: vi.fn(),
}))
vi.mock('../lib/members', () => ({
  findMemberByNumber: vi.fn().mockResolvedValue(null),
  settleTab: vi.fn(),
}))

// The page is tested for what IT does (checkout, and the handlers it passes
// down); every child is a stub with just enough buttons to drive them.
vi.mock('../components/till/PinLoginScreen', () => ({ default: () => <div data-testid="pin-login" /> }))
vi.mock('../components/till/CategoryFilter', () => ({ default: () => null }))
vi.mock('../components/till/ProductGrid', () => ({
  default: ({ onAdded }) => <button onClick={() => onAdded({ id: 'p1', name: 'Guinness' })}>Tap Guinness tile</button>,
}))
vi.mock('../components/till/MemberLookup', () => ({ default: () => null }))
vi.mock('../components/till/MembersOnlyToggle', () => ({ default: () => null }))
vi.mock('../components/till/WastageModal', () => ({ default: () => null }))
vi.mock('../components/till/StaffDrinkModal', () => ({ default: () => null }))
vi.mock('../components/till/CashbackModal', () => ({ default: () => null }))
vi.mock('../components/till/PrizeWinModal', () => ({ default: () => null }))
vi.mock('../components/till/ShotBundleModal', () => ({ default: () => null }))
vi.mock('../components/till/BottleBundleModal', () => ({ default: () => null }))
vi.mock('../components/guests/GuestSignInModal', () => ({ default: () => null }))
vi.mock('../components/till/RecentSalesModal', () => ({
  default: () => <div data-testid="recent-sales" />,
}))
vi.mock('../components/till/OrderPanel', () => ({
  default: ({ onCheckout, undo, onUndo, onSettleAndPay }) => (
    <div>
      <button onClick={() => onSettleAndPay('card', 20).catch(err => { globalThis.settleError = err })}>Settle And Pay</button>
      {undo && <button onClick={onUndo}>Undo {undo.name}</button>}
      <button onClick={() => onCheckout('card')}>Pay Card</button>
      <button onClick={() => onCheckout('cash')}>Pay Cash</button>
      <button onClick={() => onCheckout('tab')}>Pay Tab</button>
    </div>
  ),
}))
vi.mock('../components/till/OneForStaffModal', () => ({
  default: ({ onAdd }) => (
    <div>
      <button onClick={() => onAdd({ id: 'p1', name: 'Guinness', standard_price: 7.4 }, { id: 'staff-9', name: 'Dave' })}>
        Credit for Dave
      </button>
      <button onClick={() => onAdd({ id: 'p1', name: 'Guinness', standard_price: 7.4 }, { id: 'staff-1', name: 'Sam' })}>
        Credit for Sam
      </button>
    </div>
  ),
}))

const guinness = { product_id: 'p1', name: 'Guinness', quantity: 2, unit_price: 7.4, subtotal: 14.8, member_price_applied: false }
const lager = { product_id: 'p2', name: 'Lager', quantity: 1, unit_price: 5, subtotal: 5, member_price_applied: true }

const eventsOfType = type => logEvent.mock.calls.filter(c => c[0] === type)
let consoleError

function renderTill(state = {}) {
  useSessionStore.setState({ activeStaff: { id: 'staff-1', name: 'Sam' } })
  useTillStore.setState({ orderItems: [guinness, lager], activeMember: null, membersOnlyMode: false, ...state })
  return render(<TillPage />)
}

async function pay(method = 'Card') {
  // The desktop and mobile panels can both be mounted; either drives the same handler.
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: `Pay ${method}` })[0]) })
  await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
}

beforeEach(() => {
  vi.clearAllMocks()
  saveOrder.mockResolvedValue('online')
  printReceipt.mockResolvedValue(undefined)
  getPrinterIp.mockReturnValue('192.168.1.100')
  tabBlockAfterPayment.mockResolvedValue(null)
  // null = "the fresh read failed": the till falls back to the member row it has.
  fetchTabStanding.mockResolvedValue(null)
  queuedTabTotal.mockResolvedValue(0)
  bumpCachedTabBalance.mockResolvedValue(undefined)
  useSyncStore.setState({ isOnline: true })
  useToastStore.setState({ toasts: [] })
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => consoleError.mockRestore())

describe('TillPage — sale.completed', () => {
  it('logs the sale once it has been saved and the receipt printed', async () => {
    renderTill()
    await pay('Card')
    expect(saveOrder).toHaveBeenCalledOnce()
    expect(printReceipt).toHaveBeenCalledOnce()
    expect(logEvent.mock.calls).toEqual([
      ['sale.completed', {
        order_id: 'order-0001', total: 19.8, method: 'card', lines: 2, saved: 'online', printed: true,
      }, { severity: 0 }],
    ])
  })

  it('is logged AFTER saveOrder returns, never before', async () => {
    let finishSave
    saveOrder.mockReturnValue(new Promise(resolve => { finishSave = resolve }))
    renderTill()
    fireEvent.click(screen.getAllByRole('button', { name: 'Pay Card' })[0])
    await waitFor(() => expect(saveOrder).toHaveBeenCalled())
    expect(logEvent).not.toHaveBeenCalled()
    await act(async () => { finishSave('online') })
    await waitFor(() => expect(eventsOfType('sale.completed')).toHaveLength(1))
  })

  it.each([
    ['offline', 1],
    ['fallback', 1],
  ])('a sale saved %s is severity %i', async (saved, severity) => {
    saveOrder.mockResolvedValue(saved)
    renderTill()
    await pay('Cash')
    const [[, detail, opts]] = eventsOfType('sale.completed')
    expect(detail).toMatchObject({ order_id: 'order-0001', method: 'cash', saved, printed: true })
    expect(detail).not.toHaveProperty('items')
    expect(opts).toEqual({ severity })
  })

  it('a sale that could not be stored anywhere is severity 2 and carries its lines', async () => {
    saveOrder.mockResolvedValue('failed')
    renderTill({ activeMember: { id: 'm1', name: 'Alice', pin_hash: 'SECRET', phone: '07700 900123' } })
    await pay('Card')
    // exactly as before: the receipt still prints and the order is cleared
    expect(printReceipt).toHaveBeenCalledOnce()
    expect(eventsOfType('sale.completed')).toEqual([
      ['sale.completed', {
        order_id: 'order-0001',
        total: 19.8,
        method: 'card',
        lines: 2,
        saved: 'failed',
        printed: true,
        member_id: 'm1',
        items: [
          { product_id: 'p1', quantity: 2, unit_price: 7.4 },
          { product_id: 'p2', quantity: 1, unit_price: 5 },
        ],
      }, { severity: 2 }],
    ])
    // the member's id, never the member record
    const logged = JSON.stringify(logEvent.mock.calls)
    expect(logged).not.toContain('SECRET')
    expect(logged).not.toContain('07700')
  })

  it('printed is false, and the failure is logged, when the receipt does not print', async () => {
    printReceipt.mockRejectedValue(new Error('Bridge returned 502: printer offline'))
    renderTill()
    await pay('Card')
    expect(logEvent.mock.calls).toEqual([
      ['receipt.print_failed', {
        what: 'receipt', message: 'Bridge returned 502: printer offline', order_id: 'order-0001',
      }, { severity: 1 }],
      ['sale.completed', {
        order_id: 'order-0001', total: 19.8, method: 'card', lines: 2, saved: 'online', printed: false,
      }, { severity: 0 }],
    ])
  })

  it('printed is false when no printer is configured (the job is silently skipped)', async () => {
    getPrinterIp.mockReturnValue(null)
    renderTill()
    await pay('Card')
    expect(eventsOfType('sale.completed')[0][1]).toMatchObject({ printed: false })
    expect(eventsOfType('receipt.print_failed')).toEqual([])
  })

  it('the order sent to saveOrder is unchanged by the logging', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice' } })
    await pay('Tab')
    const [order, items] = saveOrder.mock.calls[0]
    expect(order).toMatchObject({
      id: 'order-0001', member_id: 'm1', staff_id: 'staff-1', payment_method: 'tab',
      total_amount: 19.8, status: 'paid', till_id: 'till-1',
    })
    expect(items).toEqual([
      { product_id: 'p1', quantity: 2, unit_price: 7.4, member_price_applied: false, staff_credit_for: null },
      { product_id: 'p2', quantity: 1, unit_price: 5, member_price_applied: true, staff_credit_for: null },
    ])
  })
})

describe('TillPage — blocked tab', () => {
  const blockedMember = { id: 'm1', name: 'Alice', tab_balance: 20, tab_blocked: true }

  it('refuses the tab sale, saves nothing, and logs the attempt', async () => {
    renderTill({ activeMember: blockedMember })
    logEvent.mockClear()
    // not pay(): that waits for the order to clear, and a refused sale stays on the till
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
    expect(saveOrder).not.toHaveBeenCalled()
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(eventsOfType('tab.sale_refused_blocked')).toEqual([
      ['tab.sale_refused_blocked', { member_id: 'm1', member_name: 'Alice', total: 19.8 }, { severity: 1 }],
    ])
    expect(eventsOfType('sale.completed')).toEqual([])
  })

  it('logs no refusal when the same member pays by card', async () => {
    saveOrder.mockResolvedValue('online')
    renderTill({ activeMember: blockedMember })
    logEvent.mockClear()
    await pay('Card')
    expect(eventsOfType('tab.sale_refused_blocked')).toEqual([])
  })

  it('refuses when a fresh read finds the tab was blocked after the member was put on the sale', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: true, tab_balance: 20, tab_limit: null })
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 20, tab_blocked: false } })
    logEvent.mockClear()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
    expect(fetchTabStanding).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(useTillStore.getState().activeMember).toMatchObject({ tab_blocked: true })
    expect(eventsOfType('tab.sale_refused_blocked')).toEqual([
      ['tab.sale_refused_blocked', { member_id: 'm1', member_name: 'Alice', total: 19.8 }, { severity: 1 }],
    ])
  })

  it('does not ask the server when the member on the sale is already known to be blocked', async () => {
    renderTill({ activeMember: blockedMember })
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
    expect(fetchTabStanding).not.toHaveBeenCalled()
  })
})

describe('TillPage — tab limit', () => {
  const alice = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 5, tab_limit: 30 }
  const payTab = () =>
    act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
  const hasToast = message =>
    useToastStore.getState().toasts.some(t => t.message === message && t.type === 'error')

  it('refuses a tab sale that would go over the limit: nothing saved, a toast, and the attempt logged', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 15, tab_limit: 30 })
    renderTill({ activeMember: alice })
    logEvent.mockClear()
    await payTab()
    expect(saveOrder).not.toHaveBeenCalled()
    expect(printReceipt).not.toHaveBeenCalled()
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(hasToast("This would take Alice's tab to £34.80 — over their £30.00 limit. Take cash or card")).toBe(true)
    expect(logEvent.mock.calls).toEqual([
      ['tab.sale_refused_over_limit', {
        member_id: 'm1', member_name: 'Alice', total: 19.8, balance: 15, limit: 30, would_be: 34.8,
      }, { severity: 1 }],
    ])
    // The member on the order now shows what the server said.
    expect(useTillStore.getState().activeMember).toMatchObject({ id: 'm1', tab_balance: 15, tab_limit: 30 })
  })

  it('allows a sale that lands exactly on the limit', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 10.2, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder.mock.calls[0][0]).toMatchObject({ member_id: 'm1', payment_method: 'tab', total_amount: 19.8 })
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('a limit below what is already owed stops any further tab sale', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 40, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    expect(saveOrder).not.toHaveBeenCalled()
    expect(hasToast("This would take Alice's tab to £59.80 — over their £30.00 limit. Take cash or card")).toBe(true)
  })

  it('falls back to the member row it has when the fresh read fails, rather than skipping the check', async () => {
    fetchTabStanding.mockResolvedValue(null)
    renderTill({ activeMember: { ...alice, tab_balance: 15 } })
    logEvent.mockClear()
    await payTab()
    expect(fetchTabStanding).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')[0][1]).toMatchObject({ balance: 15, limit: 30, would_be: 34.8 })
  })

  it('a failed read does not stop a sale that the cached row allows', async () => {
    fetchTabStanding.mockResolvedValue(null)
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder).toHaveBeenCalledOnce()
  })

  it('on a database with no tab_limit column yet, only the block is checked', async () => {
    // What fetchTabStanding answers there: no limit, whatever the cached row says.
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 500, tab_limit: null })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder).toHaveBeenCalledOnce()
    expect(queuedTabTotal).not.toHaveBeenCalled()
  })

  it('counts tab sales this till has rung for the member and not yet sent', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 5, tab_limit: 30 })
    queuedTabTotal.mockResolvedValue(10)
    renderTill({ activeMember: alice })
    logEvent.mockClear()
    await payTab()
    expect(queuedTabTotal).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')[0][1]).toMatchObject({ balance: 15, would_be: 34.8 })
  })

  it('two rounds rung offline add up: the second is refused', async () => {
    // A stand-in for the offline queue: saveOrder queues, queuedTabTotal reads it.
    const queue = []
    saveOrder.mockImplementation(async order => { queue.push(order); return 'offline' })
    queuedTabTotal.mockImplementation(async id => queue
      .filter(o => o.member_id === id && o.payment_method === 'tab')
      .reduce((sum, o) => sum + o.total_amount, 0))
    useSyncStore.setState({ isOnline: false })
    const offlineAlice = { ...alice, tab_balance: 0 }

    renderTill({ activeMember: offlineAlice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(queue).toHaveLength(1)
    expect(fetchTabStanding).not.toHaveBeenCalled()
    // A queued sale is counted from the queue, so the cache is not bumped as well.
    expect(bumpCachedTabBalance).not.toHaveBeenCalled()

    // Same member, same round again, still offline, from the same cached row.
    act(() => { useTillStore.setState({ orderItems: [guinness, lager], activeMember: offlineAlice }) })
    await payTab()
    expect(queue).toHaveLength(1)
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(hasToast("This would take Alice's tab to £39.60 — over their £30.00 limit. Take cash or card")).toBe(true)
  })

  it('adds a stored tab sale to the cached balance and to the sale just completed', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 10.2, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(bumpCachedTabBalance).toHaveBeenCalledWith('m1', 19.8)
    expect(useTillStore.getState().lastSale.member).toMatchObject({ id: 'm1', tab_balance: 30, tab_limit: 30 })
  })

  it('does not touch the cached balance for a card sale', async () => {
    renderTill({ activeMember: alice })
    await pay('Card')
    expect(bumpCachedTabBalance).not.toHaveBeenCalled()
    expect(useTillStore.getState().lastSale.member).toEqual(alice)
  })

  it('never limits cash or card, however far over the limit the tab is', async () => {
    renderTill({ activeMember: { ...alice, tab_balance: 400 } })
    logEvent.mockClear()
    await pay('Card')
    expect(saveOrder).toHaveBeenCalledOnce()
    expect(fetchTabStanding).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('never limits one more and settle: paying a tab is not a tab sale', async () => {
    settleTab.mockResolvedValue(380)
    renderTill({ activeMember: { ...alice, tab_balance: 400 } })
    logEvent.mockClear()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Settle And Pay' })[0]) })
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(settleTab).toHaveBeenCalledWith('m1', 20, 'card', 'staff-1')
    expect(saveOrder.mock.calls[0][0]).toMatchObject({ payment_method: 'card' })
    expect(fetchTabStanding).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('re-reads a member who has a limit, so a tab paid down or a limit raised elsewhere does not leave Tab greyed out', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...alice, tab_balance: 2, tab_limit: 50 })
    renderTill({ activeMember: { ...alice, tab_balance: 28 } })
    await waitFor(() => expect(useTillStore.getState().activeMember).toMatchObject({ tab_balance: 2, tab_limit: 50 }))
    expect(findMemberByNumber).toHaveBeenCalledWith('M0001')
    // Quietly: nothing was blocked, so there is nothing to announce.
    expect(useToastStore.getState().toasts.some(t => t.message === "Alice's tab is no longer blocked")).toBe(false)
  })

  it('does not take a re-read that says the member is now blocked: the live check at Tab decides that', async () => {
    const onSale = { ...alice, tab_balance: 28 }
    findMemberByNumber.mockResolvedValueOnce({ ...alice, tab_balance: 28, tab_blocked: true })
    renderTill({ activeMember: onSale })
    await waitFor(() => expect(findMemberByNumber).toHaveBeenCalledWith('M0001'))
    await act(async () => {})
    expect(useTillStore.getState().activeMember).toBe(onSale)
  })

  it('does not re-read a member who has no limit and is not blocked', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 5 } })
    await act(async () => {})
    expect(findMemberByNumber).not.toHaveBeenCalled()
  })
})

describe('TillPage — a block that lifted somewhere else', () => {
  const blocked = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 0, tab_blocked: true, tab_block_auto: true }

  it('stops refusing the tab once the database says the block has lifted', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...blocked, tab_blocked: false, tab_block_auto: false })
    renderTill({ activeMember: blocked })
    await waitFor(() => expect(useTillStore.getState().activeMember.tab_blocked).toBe(false))
    expect(findMemberByNumber).toHaveBeenCalledWith('M0001')
    expect(useToastStore.getState().toasts.some(
      t => t.message === "Alice's tab is no longer blocked" && t.type === 'success')).toBe(true)
  })

  it('leaves a member who is still blocked as they are', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...blocked })
    renderTill({ activeMember: blocked })
    await waitFor(() => expect(findMemberByNumber).toHaveBeenCalledWith('M0001'))
    expect(useTillStore.getState().activeMember).toBe(blocked)
    expect(useToastStore.getState().toasts.some(t => t.message === "Alice's tab is no longer blocked")).toBe(false)
  })

  it('does not ask about a member whose tab is not blocked', async () => {
    renderTill({ activeMember: { ...blocked, tab_blocked: false, tab_block_auto: false } })
    await act(async () => {})
    expect(findMemberByNumber).not.toHaveBeenCalled()
  })
})

describe('TillPage — putting a blocked member on a sale', () => {
  const messages = () => useToastStore.getState().toasts.map(t => t.message)

  it('says an automatic block lasts until the tab is paid in full', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true, tab_block_auto: true } })
    await waitFor(() => expect(messages()).toContain(
      "Alice's tab is blocked until it is paid in full — cash or card, or settle the tab"))
    expect(messages()).not.toContain("Alice's tab is blocked — cash or card only")
  })

  it('words a block set by staff as before', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true, tab_block_auto: false } })
    await waitFor(() => expect(messages()).toContain("Alice's tab is blocked — cash or card only"))
  })

  it('words a block as before when the row has no tab_block_auto (cached before the update)', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true } })
    await waitFor(() => expect(messages()).toContain("Alice's tab is blocked — cash or card only"))
  })
})

describe('TillPage — one more and settle', () => {
  const alice = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 20 }
  const settleAndPay = () =>
    act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Settle And Pay' })[0]) })

  beforeEach(() => { globalThis.settleError = null })

  it('settles the tab, then rings the round as a normal card sale', async () => {
    settleTab.mockResolvedValue(0)
    renderTill({ activeMember: alice })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(settleTab).toHaveBeenCalledWith('m1', 20, 'card', 'staff-1')
    // The round is NOT a tab sale and carries only its own total.
    const [order] = saveOrder.mock.calls[0]
    expect(order).toMatchObject({ member_id: 'm1', payment_method: 'card', total_amount: 19.8 })
    // The tab is paid before the sale is stored.
    expect(settleTab.mock.invocationCallOrder[0]).toBeLessThan(saveOrder.mock.invocationCallOrder[0])
    // One receipt for everything handed over.
    expect(printReceipt.mock.calls[0][0]).toMatchObject({ total: 39.8, paymentMethod: 'card' })
    expect(eventsOfType('sale.completed')[0][1]).toMatchObject({ total: 19.8, method: 'card', tab_settled: 20 })
    expect(useTillStore.getState().lastSale).toMatchObject({ total: 19.8, tabSettled: 20, member: { tab_balance: 0 } })
  })

  it('a part payment leaves the rest on the tab', async () => {
    settleTab.mockResolvedValue(12)
    renderTill({ activeMember: { ...alice, tab_balance: 32 } })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(useTillStore.getState().lastSale).toMatchObject({ tabSettled: 20, member: { tab_balance: 12 } })
  })

  it('says so when the payment lifts an automatic block', async () => {
    settleTab.mockResolvedValue(0)
    tabBlockAfterPayment.mockResolvedValue('lifted')
    const blocked = { ...alice, tab_blocked: true, tab_block_auto: true }
    renderTill({ activeMember: blocked })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(tabBlockAfterPayment).toHaveBeenCalledWith(blocked, 0)
    expect(useToastStore.getState().toasts.some(t => t.message === 'Tab paid — block lifted' && t.type === 'success')).toBe(true)
    // The member on the sale is no longer shown as blocked.
    expect(useTillStore.getState().lastSale.member).toMatchObject({ tab_balance: 0, tab_blocked: false, tab_block_auto: false })
  })

  it('warns when a tab staff blocked is paid in full and still blocked', async () => {
    settleTab.mockResolvedValue(0)
    tabBlockAfterPayment.mockResolvedValue('still_blocked')
    renderTill({ activeMember: { ...alice, tab_blocked: true, tab_block_auto: false } })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(useToastStore.getState().toasts.some(
      t => t.message === 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.' && t.type === 'error')).toBe(true)
    expect(useTillStore.getState().lastSale.member).toMatchObject({ tab_blocked: true })
  })

  it('does not ask about the block when the tab could not be settled', async () => {
    settleTab.mockRejectedValue(new Error('network down'))
    renderTill({ activeMember: { ...alice, tab_blocked: true, tab_block_auto: true } })
    await settleAndPay()
    expect(globalThis.settleError?.message).toBe('network down')
    expect(tabBlockAfterPayment).not.toHaveBeenCalled()
  })

  it('records nothing and keeps the order when the tab cannot be settled', async () => {
    settleTab.mockRejectedValue(new Error('network down'))
    renderTill({ activeMember: alice })
    await settleAndPay()
    expect(globalThis.settleError?.message).toBe('network down')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(printReceipt).not.toHaveBeenCalled()
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(useTillStore.getState().activeMember).toEqual(alice)
  })

  it('an ordinary sale carries no tab_settled', async () => {
    renderTill()
    await pay('Card')
    expect(eventsOfType('sale.completed')[0][1]).not.toHaveProperty('tab_settled')
  })
})

describe('TillPage — undo', () => {
  it('logs the drink taken back off the order by Undo', async () => {
    renderTill()
    const tile = (await screen.findAllByRole('button', { name: 'Tap Guinness tile' }))[0]
    logEvent.mockClear()
    fireEvent.click(tile)
    expect(logEvent).not.toHaveBeenCalled() // adding is not an event; the sale records it
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo Guinness' })[0])
    expect(logEvent.mock.calls).toEqual([
      ['cart.item_undone', { product: 'Guinness', product_id: 'p1' }],
    ])
  })
})

describe('TillPage — one for staff', () => {
  it('logs who the drink was rung for', () => {
    renderTill({ orderItems: [] })
    fireEvent.click(screen.getByRole('button', { name: 'One for staff' }))
    fireEvent.click(screen.getByRole('button', { name: 'Credit for Dave' }))
    expect(useTillStore.getState().orderItems).toHaveLength(1)
    expect(logEvent.mock.calls).toEqual([
      ['cart.staff_credit_added', {
        product: 'Guinness', for_staff_id: 'staff-9', for_staff_name: 'Dave', self_award: false,
      }, { severity: 0 }],
    ])
  })

  it('flags the server ringing one in for themselves', () => {
    renderTill({ orderItems: [] })
    fireEvent.click(screen.getByRole('button', { name: 'One for staff' }))
    fireEvent.click(screen.getByRole('button', { name: 'Credit for Sam' }))
    expect(logEvent.mock.calls).toEqual([
      ['cart.staff_credit_added', {
        product: 'Guinness', for_staff_id: 'staff-1', for_staff_name: 'Sam', self_award: true,
      }, { severity: 1 }],
    ])
  })
})

describe('TillPage — other events', () => {
  it('logs that today\'s sales list was opened (Fix Payment)', () => {
    renderTill()
    fireEvent.click(screen.getByRole('button', { name: 'Fix payment' }))
    expect(screen.getByTestId('recent-sales')).toBeInTheDocument()
    expect(logEvent.mock.calls).toEqual([['sales.recent_viewed']])
  })

  it('logs members-only mode switching itself off when the till has no staff', () => {
    useSessionStore.setState({ activeStaff: null })
    useTillStore.setState({ orderItems: [], activeMember: null, membersOnlyMode: true })
    render(<TillPage />)
    expect(screen.getByTestId('pin-login')).toBeInTheDocument()
    expect(useTillStore.getState().membersOnlyMode).toBe(false)
    expect(logEvent.mock.calls).toEqual([
      ['pricing.members_only_mode_off', { reason: 'staff_signed_out' }, { severity: 1 }],
    ])
  })

  it('logs nothing at the PIN screen when the mode was already off', () => {
    useSessionStore.setState({ activeStaff: null })
    useTillStore.setState({ orderItems: [], activeMember: null, membersOnlyMode: false })
    render(<TillPage />)
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('logs nothing just for showing the till', async () => {
    renderTill()
    // loaded: the placeholder tiles have gone
    await waitFor(() => expect(document.querySelector('.animate-pulse')).toBeNull())
    expect(logEvent).not.toHaveBeenCalled()
  })
})
