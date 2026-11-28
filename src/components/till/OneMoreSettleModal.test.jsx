import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import OneMoreSettleModal from './OneMoreSettleModal'
import { findMemberByNumber } from '../../lib/members'
import { useTillStore } from '../../stores/tillStore'

vi.mock('../../lib/audit/log', () => ({ logEvent: vi.fn() }))
vi.mock('../../lib/members', () => ({ findMemberByNumber: vi.fn() }))

const alice = { id: 'm1', name: 'Alice Byrne', membership_number: 'M0001', tab_balance: 20 }
let consoleError

async function open(props = {}) {
  const onPay = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  render(<OneMoreSettleModal member={alice} orderTotal={5.5} onPay={onPay} onClose={onClose} {...props} />)
  await waitFor(() => expect(screen.queryByText('Checking…')).toBeNull())
  return { onPay, onClose, ...props }
}

const click = name => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })

beforeEach(() => {
  vi.clearAllMocks()
  findMemberByNumber.mockResolvedValue(alice)
  useTillStore.setState({ activeMember: alice })
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => consoleError.mockRestore())

describe('OneMoreSettleModal', () => {
  it('shows the round, the tab and the one figure to ask for', async () => {
    await open()
    expect(screen.getByText('£5.50')).toBeInTheDocument()
    expect(screen.getByText('£20.00')).toBeInTheDocument()
    expect(screen.getByText('£25.50')).toBeInTheDocument()
  })

  it('uses the tab balance as it is NOW, not the one the till looked up earlier', async () => {
    const fresh = { ...alice, tab_balance: 31.4 }
    findMemberByNumber.mockResolvedValue(fresh)
    const { onPay } = await open()
    expect(screen.getByText('£36.90')).toBeInTheDocument()
    expect(useTillStore.getState().activeMember).toEqual(fresh)
    await click('Card')
    expect(onPay).toHaveBeenCalledWith('card', 31.4)
  })

  it('takes no payment until the balance has been checked', () => {
    findMemberByNumber.mockReturnValue(new Promise(() => {}))
    render(<OneMoreSettleModal member={alice} orderTotal={5.5} onPay={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Card' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cash' })).toBeDisabled()
  })

  it('falls back to the balance the till has when the check fails', async () => {
    findMemberByNumber.mockRejectedValue(new Error('offline'))
    const { onPay } = await open()
    await click('Card')
    expect(onPay).toHaveBeenCalledWith('card', 20)
  })

  it('card: pays and closes', async () => {
    const { onPay, onClose } = await open()
    await click('Card')
    expect(onPay).toHaveBeenCalledWith('card', 20)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('refuses when the tab was paid off on another till', async () => {
    findMemberByNumber.mockResolvedValue({ ...alice, tab_balance: 0 })
    await open()
    expect(screen.getByRole('alert')).toHaveTextContent('already been paid off')
    expect(screen.getByRole('button', { name: 'Card' })).toBeDisabled()
  })

  it('stays open and says nothing was recorded when the tab cannot be settled', async () => {
    const onPay = vi.fn().mockRejectedValue(new Error('network down'))
    const { onClose } = await open({ onPay })
    await click('Card')
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t settle the tab — network down. Nothing has been recorded')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Card' })).toBeEnabled()
  })

  it('cash: asks for the combined total, pays on Confirm, closes on Done', async () => {
    const { onPay, onClose } = await open()
    await click('Cash')
    expect(screen.getByText('Cash payment')).toBeInTheDocument()
    expect(onPay).not.toHaveBeenCalled()
    await click('Exact')
    await click('Confirm')
    expect(onPay).toHaveBeenCalledWith('cash', 20)
    // Change screen stays up until staff are done at the drawer.
    expect(screen.getByText('Give change')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await click('Done')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('cash: a failed settle drops the change screen and shows the error', async () => {
    const onPay = vi.fn().mockRejectedValue(new Error('network down'))
    const { onClose } = await open({ onPay })
    await click('Cash')
    await click('Exact')
    await click('Confirm')
    expect(screen.queryByText('Give change')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing has been recorded')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('cancelling the cash screen takes nothing', async () => {
    const { onPay, onClose } = await open()
    await click('Cash')
    // Two Cancels are on screen; the cash screen's is the later one.
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)) })
    expect(screen.queryByText('Cash payment')).toBeNull()
    expect(onPay).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
