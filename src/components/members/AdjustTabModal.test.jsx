import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import AdjustTabModal from './AdjustTabModal'

vi.mock('../../lib/tabs', () => ({ adjustTabBalance: vi.fn() }))
vi.mock('../../lib/audit/log', () => ({ logEvent: vi.fn() }))
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: () => ({ activeStaff: { id: 'staff-1' } }),
}))

import { adjustTabBalance } from '../../lib/tabs'
import { logEvent } from '../../lib/audit/log'

const alice = { id: 'm1', name: 'Alice', tab_balance: 18, tab_blocked: false, tab_limit: null }

function renderModal(member) {
  const onAdjusted = vi.fn()
  render(<AdjustTabModal member={member} onClose={vi.fn()} onAdjusted={onAdjusted} />)
  return { onAdjusted }
}

const chooseAdd = () => fireEvent.click(screen.getByRole('button', { name: 'Add (+)' }))

function apply(amount, reason = 'Missed round') {
  fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: amount } })
  fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: reason } })
  fireEvent.submit(screen.getByLabelText(/amount/i).closest('form'))
}

beforeEach(() => {
  vi.clearAllMocks()
  adjustTabBalance.mockResolvedValue(undefined)
})

describe('AdjustTabModal — adding to a restricted tab', () => {
  it('an ordinary add has no warning and no extra log entry', async () => {
    const { onAdjusted } = renderModal(alice)
    chooseAdd()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(adjustTabBalance).toHaveBeenCalledWith('m1', 5, 'Missed round', 'staff-1')
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('warns before adding to a blocked tab, still allows it, and logs it for Nikki', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_blocked: true })
    chooseAdd()
    expect(screen.getByRole('status')).toHaveTextContent("Alice's tab is blocked")
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(logEvent.mock.calls).toEqual([
      ['tab.added_despite_restriction', {
        member_id: 'm1', member_name: 'Alice', amount: 5, balance_after: 23,
        blocked: true, over_limit: false, reason: 'Missed round',
      }, { severity: 2 }],
    ])
  })

  it('warns once the amount typed would take the tab over its limit, and logs it', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_limit: 20 })
    chooseAdd()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '5' } })
    expect(screen.getByRole('status')).toHaveTextContent("This takes Alice's tab over its £20.00 limit")
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(logEvent.mock.calls).toEqual([
      ['tab.added_despite_restriction', {
        member_id: 'm1', member_name: 'Alice', amount: 5, balance_after: 23,
        blocked: false, over_limit: true, limit: 20, reason: 'Missed round',
      }, { severity: 2 }],
    ])
  })

  it('adding up to exactly the limit is an ordinary add', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_limit: 20 })
    chooseAdd()
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '2' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('2')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(2))
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('reducing a blocked, over-limit tab has no warning and no extra log entry', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_balance: 30, tab_blocked: true, tab_limit: 20 })
    // A tab with money on it opens on Reduce.
    expect(screen.getByRole('button', { name: 'Reduce (−)' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('5', 'Wrote off')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(-5))
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('logs nothing when the adjustment itself fails', async () => {
    adjustTabBalance.mockRejectedValue(new Error('boom'))
    const { onAdjusted } = renderModal({ ...alice, tab_blocked: true })
    chooseAdd()
    apply('5')
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
    expect(onAdjusted).not.toHaveBeenCalled()
    expect(logEvent).not.toHaveBeenCalled()
  })
})
