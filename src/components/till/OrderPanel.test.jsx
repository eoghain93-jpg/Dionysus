import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup, within } from '@testing-library/react'
import OrderPanel from './OrderPanel'
import { useTillStore } from '../../stores/tillStore'
import { logEvent } from '../../lib/audit/log'
import { useSyncStore } from '../../stores/syncStore'

vi.mock('../../lib/members', () => ({ findMemberByNumber: vi.fn().mockResolvedValue(null) }))

vi.mock('../../lib/audit/log', () => ({ logEvent: vi.fn() }))

const guinness = { product_id: 'p1', name: 'Guinness', quantity: 3, unit_price: 7.4, subtotal: 22.2, member_price_applied: false, promo_price_applied: false }
const lager = { product_id: 'p2', name: 'Lager', quantity: 1, unit_price: 5, subtotal: 5, member_price_applied: false, promo_price_applied: false }
const alice = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 12.5 }

function renderPanel(state = {}) {
  useTillStore.setState({ orderItems: [], activeMember: null, membersOnlyMode: false, ...state })
  const onCheckout = vi.fn().mockResolvedValue(undefined)
  render(<OrderPanel onCheckout={onCheckout} />)
  return { onCheckout }
}

const items = () => useTillStore.getState().orderItems

beforeEach(() => {
  vi.clearAllMocks()
})

describe('OrderPanel — removing a line', () => {
  // The redesign has no separate remove button: minus on the last one of a
  // line removes it (and the button says so).
  it('removes the line and logs what came off the order', () => {
    const oneGuinness = { ...guinness, quantity: 1, subtotal: 7.4 }
    renderPanel({ orderItems: [oneGuinness, lager] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Guinness' }))
    expect(items().map(i => i.name)).toEqual(['Lager'])
    expect(logEvent.mock.calls).toEqual([
      ['cart.line_removed', { product: 'Guinness', quantity: 1, unit_price: 7.4, value: 7.4 }, { severity: 1 }],
    ])
  })

  it('logs BOTH lines when one tap removes two (a shot-bundle line shares its key with a plain line)', () => {
    const plain = { product_id: 's1', name: 'Sambuca', quantity: 1, unit_price: 4, subtotal: 4 }
    const bundle = { product_id: 's1', name: 'Sambuca', quantity: 2, unit_price: 2.5, subtotal: 5, bundle_price_applied: true }
    // The two lines also share a React key in the live panel; keep that
    // long-standing warning out of the test output.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderPanel({ orderItems: [plain, bundle] })
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove Sambuca' })[0])
    consoleError.mockRestore()
    expect(items()).toEqual([])
    expect(logEvent.mock.calls).toEqual([
      ['cart.line_removed', { product: 'Sambuca', quantity: 1, unit_price: 4, value: 4 }, { severity: 1 }],
      ['cart.line_removed', { product: 'Sambuca', quantity: 2, unit_price: 2.5, value: 5, bundle: true }, { severity: 1 }],
    ])
  })

  it('says whose drink it was when a "one for staff" line is removed', () => {
    const credit = { line_id: 'credit:s9:p1', product_id: 'p1', name: 'Guinness', quantity: 1, unit_price: 7.4, subtotal: 7.4, staff_credit_for: 's9', staff_credit_name: 'Dave' }
    renderPanel({ orderItems: [guinness, credit] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Guinness' }))
    // only the credit line went — the buyer's own Guinness stays
    expect(items()).toEqual([guinness])
    expect(logEvent.mock.calls).toEqual([
      ['cart.line_removed', { product: 'Guinness', quantity: 1, unit_price: 7.4, value: 7.4, for_staff: 'Dave' }, { severity: 1 }],
    ])
  })
})

describe('OrderPanel — changing a quantity', () => {
  it('logs cart.quantity_reduced with the value taken off', () => {
    renderPanel({ orderItems: [guinness] })
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }))
    expect(items()[0].quantity).toBe(2)
    expect(logEvent.mock.calls).toEqual([
      ['cart.quantity_reduced', { product: 'Guinness', from: 3, to: 2, value_removed: 7.4 }, { severity: 1 }],
    ])
  })

  it('minus to zero counts as a removed line, not a reduced quantity', () => {
    renderPanel({ orderItems: [lager] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Lager' }))
    expect(items()).toEqual([])
    expect(logEvent.mock.calls).toEqual([
      ['cart.line_removed', { product: 'Lager', quantity: 1, unit_price: 5, value: 5 }, { severity: 1 }],
    ])
  })

  it('logs nothing when a plain quantity goes up', () => {
    renderPanel({ orderItems: [guinness] })
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }))
    expect(items()[0].quantity).toBe(4)
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('logs a bundle line raised above what the deal covers', () => {
    const bundle = { line_id: 'bundle:x', product_id: 'b1', name: 'San Miguel', quantity: 5, unit_price: 4.2, subtotal: 21, bundle_price_applied: true }
    renderPanel({ orderItems: [bundle] })
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }))
    expect(items()[0].quantity).toBe(6)
    expect(logEvent.mock.calls).toEqual([
      ['cart.bundle_quantity_increased', { product: 'San Miguel', from: 5, to: 6, unit_price: 4.2 }, { severity: 1 }],
    ])
  })

  it('flags a reduced bundle line (deal price kept without the full deal)', () => {
    const bundle = { line_id: 'bundle:x', product_id: 'b1', name: 'San Miguel', quantity: 5, unit_price: 4.2, subtotal: 21, bundle_price_applied: true }
    renderPanel({ orderItems: [bundle] })
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }))
    expect(logEvent.mock.calls).toEqual([
      ['cart.quantity_reduced', { product: 'San Miguel', from: 5, to: 4, value_removed: 4.2, bundle: true }, { severity: 1 }],
    ])
  })
})

describe('OrderPanel — Void Order', () => {
  it('clears the order and logs what was thrown away', () => {
    renderPanel({ orderItems: [guinness, lager], activeMember: alice })
    // two taps: the first only arms it, and logs nothing
    fireEvent.click(screen.getByRole('button', { name: 'Void' }))
    expect(items()).toHaveLength(2)
    expect(logEvent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm void' }))
    expect(items()).toEqual([])
    expect(useTillStore.getState().activeMember).toBeNull()
    expect(logEvent.mock.calls).toEqual([
      ['cart.order_voided', {
        lines: 2,
        value: 27.2,
        member: 'Alice',
        member_id: 'm1',
        items: [
          { product: 'Guinness', quantity: 3, value: 22.2 },
          { product: 'Lager', quantity: 1, value: 5 },
        ],
      }, { severity: 1 }],
    ])
  })

  it('records a walk-in order with member: null', () => {
    renderPanel({ orderItems: [lager] })
    fireEvent.click(screen.getByRole('button', { name: 'Void' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm void' }))
    expect(logEvent.mock.calls[0][1]).toMatchObject({ lines: 1, value: 5, member: null, member_id: null })
  })

  it('offers no Void Order (and so logs nothing) on an empty order', () => {
    renderPanel()
    expect(screen.queryByRole('button', { name: /void/i })).not.toBeInTheDocument()
    expect(logEvent).not.toHaveBeenCalled()
  })
})

describe('OrderPanel — clearing the member', () => {
  it('severity 1 when lines keep their member price', () => {
    const memberPriced = { ...guinness, unit_price: 6.5, subtotal: 19.5, member_price_applied: true }
    renderPanel({ orderItems: [memberPriced, lager], activeMember: alice })
    fireEvent.click(screen.getByRole('button', { name: 'Clear member' }))
    expect(useTillStore.getState().activeMember).toBeNull()
    // nothing is repriced — exactly as before
    expect(items()).toEqual([memberPriced, lager])
    expect(logEvent.mock.calls).toEqual([
      ['cart.member_cleared', { member_id: 'm1', member_name: 'Alice', lines_at_member_price: 1 }, { severity: 1 }],
    ])
  })

  it('severity 0 when no line carries a member price', () => {
    renderPanel({ orderItems: [lager], activeMember: alice })
    fireEvent.click(screen.getByRole('button', { name: 'Clear member' }))
    expect(logEvent.mock.calls).toEqual([
      ['cart.member_cleared', { member_id: 'm1', member_name: 'Alice', lines_at_member_price: 0 }, { severity: 0 }],
    ])
  })

  it('notes when members-only mode explains the member prices', () => {
    const memberPriced = { ...guinness, member_price_applied: true }
    renderPanel({ orderItems: [memberPriced], activeMember: alice, membersOnlyMode: true })
    fireEvent.click(screen.getByRole('button', { name: 'Clear member' }))
    expect(logEvent.mock.calls[0][1]).toEqual({
      member_id: 'm1', member_name: 'Alice', lines_at_member_price: 1, members_only_mode: true,
    })
  })

  it('never logs the member record itself', () => {
    renderPanel({ orderItems: [lager], activeMember: { ...alice, pin_hash: 'SECRET', phone: '07700 900123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear member' }))
    const logged = JSON.stringify(logEvent.mock.calls)
    expect(logged).not.toContain('SECRET')
    expect(logged).not.toContain('07700')
  })
})

describe('OrderPanel — tab amount', () => {
  it('logs a tap on the blurred tab amount, and still reveals it', () => {
    renderPanel({ orderItems: [lager], activeMember: alice })
    fireEvent.click(screen.getByRole('button', { name: /tap to reveal tab amount/i }))
    expect(screen.getByRole('button', { name: /tab amount visible/i })).toBeInTheDocument()
    expect(logEvent.mock.calls).toEqual([
      ['tab.amount_revealed', { member_id: 'm1' }],
    ])
  })
})

describe('OrderPanel — checkout is untouched', () => {
  it('Card still checks out on one tap and logs nothing itself', async () => {
    const { onCheckout } = renderPanel({ orderItems: [lager] })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /card/i })) })
    expect(onCheckout).toHaveBeenCalledWith('card')
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('Cash opens the tender screen; the tender is logged on Confirm, not before', async () => {
    const { onCheckout } = renderPanel({ orderItems: [lager] })
    fireEvent.click(screen.getByRole('button', { name: /cash/i }))
    expect(onCheckout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '£10' }))
    expect(logEvent).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /confirm/i })) })
    expect(onCheckout).toHaveBeenCalledWith('cash')
    expect(logEvent.mock.calls).toEqual([
      ['sale.cash_tendered', { total: 5, tendered: 10, change: 5 }],
    ])
  })
})

describe('OrderPanel tab standing', () => {
  const item = { product_id: 'p1', name: 'Guinness', quantity: 1, unit_price: 5.5, subtotal: 5.5 }
  const member = { id: 'm1', name: 'Alice', tab_balance: 20 }

  beforeEach(() => useTillStore.setState({ orderItems: [item], activeMember: null, activeMemberTab: null, membersOnlyMode: false }))

  it('lets a member in good standing pay by tab', () => {
    useTillStore.setState({ activeMember: member })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
    expect(screen.queryByText(/tab blocked/i)).not.toBeInTheDocument()
  })

  it('disables Tab and says why when the tab is blocked', () => {
    useTillStore.setState({ activeMember: { ...member, tab_blocked: true } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Card' })).toBeEnabled()
    expect(screen.getByText(/tab blocked — cash or card only/i)).toBeInTheDocument()
  })

  it('warns when the tab is overdue but still allows it', () => {
    useTillStore.setState({ activeMember: member, activeMemberTab: { days: 23, overdue: true } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByText('No tab payment for 23 days')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })

  it('disables Tab and says why when the round would take the tab over its limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 25 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Card' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Cash' })).toBeEnabled()
    expect(screen.getByText('Over tab limit — take cash or card')).toBeInTheDocument()
  })

  it('allows a round that lands exactly on the limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 25.5 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })

  it('shows the limit beside the tab balance', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 50 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByText('of £50.00 limit')).toBeInTheDocument()
  })

  it('shows the limit even when nothing is owed yet', () => {
    useTillStore.setState({ activeMember: { ...member, tab_balance: 0, tab_limit: 30 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByText('of £30.00 limit')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })

  it('says nothing about a limit for a member who has none', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: null } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.queryByText(/of £.* limit/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })

  it('does not warn about the limit before anything is on the order', () => {
    useTillStore.setState({ orderItems: [], activeMember: { ...member, tab_balance: 40, tab_limit: 30 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })

  it('a blocked tab is worded as blocked, not as over its limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_blocked: true, tab_limit: 5 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByText('Take cash or card for this sale')).toBeInTheDocument()
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })
})

describe('OrderPanel order controls', () => {
  const item = { product_id: 'p1', name: 'Guinness', quantity: 1, unit_price: 5.5, subtotal: 5.5 }
  const member = { id: 'm1', name: 'Alice', tab_balance: 20 }

  beforeEach(() => useTillStore.setState({
    orderItems: [item], activeMember: null, activeMemberTab: null, membersOnlyMode: false,
    parkedOrders: [], parkSeq: 1, lastSale: null,
  }))

  it('needs a second tap to void the order', () => {
    render(<OrderPanel onCheckout={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Void' }))
    expect(useTillStore.getState().orderItems).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm void' }))
    expect(useTillStore.getState().orderItems).toHaveLength(0)
  })

  it('parks the order and offers it back as a chip', () => {
    render(<OrderPanel onCheckout={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Park' }))
    expect(useTillStore.getState().orderItems).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /resume parked order order 1/i }))
    expect(useTillStore.getState().orderItems).toMatchObject([{ product_id: 'p1' }])
    expect(useTillStore.getState().parkedOrders).toHaveLength(0)
  })

  // A parked order exists only in the till's memory, so the log has to say
  // what was set aside and whether it came back.
  it('logs what was parked and that it was resumed, under the same park id', () => {
    render(<OrderPanel onCheckout={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Park' }))
    const parkId = useTillStore.getState().parkedOrders[0].id
    const detail = { lines: 1, value: 5.5, member: null, member_id: null, items: [{ product: 'Guinness', quantity: 1, value: 5.5 }] }
    expect(logEvent.mock.calls).toEqual([
      ['cart.order_parked', { park_id: parkId, label: 'Order 1', ...detail }],
    ])
    logEvent.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /resume parked order order 1/i }))
    expect(logEvent.mock.calls).toEqual([
      ['cart.order_resumed', { park_id: parkId, label: 'Order 1', ...detail }],
    ])
  })

  it('logs the order that is set aside when a parked one is swapped in', () => {
    render(<OrderPanel onCheckout={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Park' }))
    const firstId = useTillStore.getState().parkedOrders[0].id
    const lager = { product_id: 'p2', name: 'Lager', quantity: 2, unit_price: 5, subtotal: 10 }
    act(() => useTillStore.setState({ orderItems: [lager] }))
    logEvent.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /resume parked order order 1/i }))
    const swapped = useTillStore.getState().parkedOrders[0]
    expect(logEvent.mock.calls.map(c => [c[0], c[1].park_id, c[1].value])).toEqual([
      ['cart.order_parked', swapped.id, 10],
      ['cart.order_resumed', firstId, 5.5],
    ])
    expect(logEvent.mock.calls[0][1].swapped_for).toBe(firstId)
  })

  it('offers the member\'s usual and the last sale again', () => {
    const onAddUsual = vi.fn()
    const onSameAgain = vi.fn()
    useTillStore.setState({
      orderItems: [], activeMember: member,
      lastSale: { items: [item], member, total: 5.5, paymentMethod: 'card' },
    })
    render(
      <OrderPanel
        onCheckout={vi.fn()}
        usual={[{ product: { id: 'p1', name: 'Guinness' }, quantity: 2 }]}
        onAddUsual={onAddUsual}
        onSameAgain={onSameAgain}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: /2 × Guinness/ }))
    expect(onAddUsual).toHaveBeenCalled()
    expect(screen.getByText(/£5\.50 by card/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Same again' }))
    expect(onSameAgain).toHaveBeenCalled()
  })

  it('drops the last sale once a different member is on the order', () => {
    const lastSale = { items: [item], member, total: 5.5, paymentMethod: 'tab' }
    useTillStore.setState({ orderItems: [], activeMember: null, lastSale })
    render(<OrderPanel onCheckout={vi.fn()} onSameAgain={vi.fn()} onFixPayment={vi.fn()} />)
    expect(screen.getByText('Sale complete')).toBeInTheDocument()

    act(() => useTillStore.setState({ activeMember: { id: 'm2', name: 'Bob', tab_balance: 0 } }))
    expect(screen.queryByText('Sale complete')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Same again' })).not.toBeInTheDocument()
    expect(screen.getByText(/nothing on the order yet/i)).toBeInTheDocument()

    // A walk-in sale's note goes too when a member is found for the next one.
    act(() => useTillStore.setState({ activeMember: null, lastSale: { ...lastSale, member: null } }))
    expect(screen.getByText('Sale complete')).toBeInTheDocument()
    act(() => useTillStore.setState({ activeMember: member }))
    expect(screen.queryByText('Sale complete')).not.toBeInTheDocument()
  })
})

describe('OrderPanel — one more and settle', () => {
  const button = () => screen.queryByRole('button', { name: 'One more & settle tab' })
  function renderWith(state, props = {}) {
    useTillStore.setState({ orderItems: [], activeMember: null, membersOnlyMode: false, ...state })
    const onSettleAndPay = vi.fn().mockResolvedValue(undefined)
    render(<OrderPanel onCheckout={vi.fn()} onSettleAndPay={onSettleAndPay} {...props} />)
    return { onSettleAndPay }
  }

  beforeEach(() => useSyncStore.setState({ isOnline: true }))

  it('is offered when the member on the sale has a tab to pay', () => {
    renderWith({ orderItems: [lager], activeMember: alice })
    expect(button()).toBeEnabled()
  })

  it('is not offered with no member, or a member who owes nothing', () => {
    renderWith({ orderItems: [lager] })
    expect(button()).toBeNull()
    cleanup()
    renderWith({ orderItems: [lager], activeMember: { ...alice, tab_balance: 0 } })
    expect(button()).toBeNull()
  })

  it('needs something on the order', () => {
    renderWith({ activeMember: alice })
    expect(button()).toBeDisabled()
  })

  it('needs the till online, and says so', () => {
    useSyncStore.setState({ isOnline: false })
    renderWith({ orderItems: [lager], activeMember: alice })
    expect(button()).toBeDisabled()
    expect(screen.getByText('Settling a tab needs the till online')).toBeInTheDocument()
  })

  it('is still offered on a blocked tab — paying a tab off is never stopped', () => {
    renderWith({ orderItems: [lager], activeMember: { ...alice, tab_blocked: true } })
    expect(button()).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
  })

  it('opens the settle screen with the round and the tab added up', async () => {
    const { onSettleAndPay } = renderWith({ orderItems: [lager], activeMember: alice })
    fireEvent.click(button())
    expect(await screen.findByText('£17.50')).toBeInTheDocument()
    const dialog = within(screen.getByRole('dialog'))
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Card' })) })
    expect(onSettleAndPay).toHaveBeenCalledWith('card', 12.5)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('OrderPanel — loyalty', () => {
  const standing = {
    eligible: true, status: 'local', stamps: 4, stamps_per_card: 10, visited_today: false, spent_today: 0, min_spend: 5,
    rewards_available: 0, rewards_pending: 0, reward_max_value: 7, status_at_risk: false, tab_limit: null,
  }
  const pint = { product_id: 'p2', name: 'Lager', quantity: 2, unit_price: 5, subtotal: 10, member_price_applied: true, promo_price_applied: false }

  it("shows the member's level and stamps", () => {
    renderPanel({ activeMember: alice, activeMemberLoyalty: standing, orderItems: [pint] })
    const card = within(screen.getByTestId('loyalty-card'))
    expect(card.getByText('Local')).toBeInTheDocument()
    expect(card.getByText('Stamps 4/10')).toBeInTheDocument()
    expect(card.getByText('This sale adds a stamp')).toBeInTheDocument()
    expect(screen.queryByTestId('loyalty-keep-level')).toBeNull()
  })

  it('warns when the level is about to be lost', () => {
    renderPanel({
      activeMember: alice,
      activeMemberLoyalty: { ...standing, status_at_risk: true, keep_visits_needed: 3, keep_by: '2027-01-09' },
    })
    expect(screen.getByTestId('loyalty-keep-level')).toHaveTextContent('3 more visits by 9 Jan to stay a Local')
  })

  it('uses a reward on one drink and can take it off again', () => {
    renderPanel({ activeMember: alice, activeMemberLoyalty: { ...standing, rewards_available: 1 }, orderItems: [pint] })
    fireEvent.click(within(screen.getByTestId('loyalty-card')).getByRole('button', { name: /Reward ready/ }))
    expect(items().find(i => i.reward)).toMatchObject({ quantity: 1, unit_price: 0, reward_value: 5 })
    expect(items().find(i => !i.reward)).toMatchObject({ quantity: 1, subtotal: 5 })
    expect(logEvent).toHaveBeenCalledWith('cart.reward_applied', { member_id: 'm1', member_name: 'Alice', product: 'Lager', value: 5 })
    fireEvent.click(screen.getByRole('button', { name: /Take off/ }))
    expect(items()).toHaveLength(1)
    expect(items()[0]).toMatchObject({ quantity: 2, unit_price: 5 })
  })

  it("applies the level's tab limit when the member has none of their own", () => {
    renderPanel({ activeMember: alice, activeMemberLoyalty: { ...standing, tab_limit: 20 }, orderItems: [pint] })
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByText('Over tab limit — take cash or card')).toBeInTheDocument()
  })

  it("lets the member's own limit win over the level's", () => {
    renderPanel({ activeMember: { ...alice, tab_limit: 100 }, activeMemberLoyalty: { ...standing, tab_limit: 20 }, orderItems: [pint] })
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })
})
