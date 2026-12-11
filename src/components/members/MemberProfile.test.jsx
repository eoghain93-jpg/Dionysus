import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import MemberProfile from './MemberProfile'

// ── Mocks ──────────────────────────────────────────────────────────────────────
const { mockAdjustTabBalance } = vi.hoisted(() => ({
  mockAdjustTabBalance: vi.fn(),
}))

vi.mock('../../lib/tabs', () => ({
  adjustTabBalance: mockAdjustTabBalance,
  setTabBlocked: vi.fn(),
  setTabLimit: vi.fn(),
  canUnblockTabs: vi.fn().mockResolvedValue(false),
}))
import { canUnblockTabs, setTabLimit } from '../../lib/tabs'
import { useToastStore } from '../../hooks/useToast'

vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: () => ({ activeStaff: { id: 'staff-1' } }),
}))

vi.mock('../../lib/audit/log', () => ({ logEvent: vi.fn() }))
import { logEvent } from '../../lib/audit/log'

// Spend history fetch — resolve with no orders.
vi.mock('../../lib/supabase', () => {
  const chain = {
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: [] }),
  }
  return { supabase: { from: () => chain } }
})

const EMPTY_TAB_MEMBER = { id: 'mem-1', name: 'Eoghain', membership_number: '42', tab_balance: '0.00' }

function renderProfile(member = EMPTY_TAB_MEMBER, props = {}) {
  const onSettleTab = vi.fn()
  render(
    <MemberProfile
      member={member}
      onClose={vi.fn()}
      onEdit={vi.fn()}
      onSettleTab={onSettleTab}
      {...props}
    />
  )
  return { onSettleTab }
}

describe('MemberProfile — adjust tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAdjustTabBalance.mockResolvedValue(undefined)
  })

  it('shows Adjust Tab even when the member has no open tab', () => {
    renderProfile()
    expect(screen.queryByRole('button', { name: /settle tab/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /adjust tab/i })).toBeInTheDocument()
  })

  it('defaults to Add on an empty tab and adds the amount', async () => {
    const { onSettleTab } = renderProfile()
    fireEvent.click(screen.getByRole('button', { name: /adjust tab/i }))

    expect(screen.getByRole('button', { name: /add \(\+\)/i })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '27.35' } })
    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: 'Bar tab carried over' } })
    fireEvent.submit(screen.getByLabelText(/amount/i).closest('form'))

    await waitFor(() => expect(onSettleTab).toHaveBeenCalled())
    expect(mockAdjustTabBalance).toHaveBeenCalledWith('mem-1', 27.35, 'Bar tab carried over', 'staff-1')
  })

  it('still defaults to Reduce when the member owes something', () => {
    renderProfile({ ...EMPTY_TAB_MEMBER, tab_balance: '12.50' })
    fireEvent.click(screen.getByRole('button', { name: /adjust tab/i }))
    expect(screen.getByRole('button', { name: /reduce/i })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('MemberProfile — tab balance', () => {
  beforeEach(() => vi.clearAllMocks())

  it('logs a tap on the blurred balance, and still reveals it', async () => {
    renderProfile({ ...EMPTY_TAB_MEMBER, tab_balance: '12.50' })
    await screen.findByText('No purchases recorded.')
    // opening the profile is logged by the page that opens it, not here
    expect(logEvent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /tap to reveal tab amount/i }))
    expect(screen.getByRole('button', { name: /tab amount visible/i })).toHaveTextContent('£12.50')
    expect(logEvent.mock.calls).toEqual([
      ['tab.amount_revealed', { member_id: 'mem-1' }],
    ])
  })
})

describe('MemberProfile — tab block wording', () => {
  beforeEach(() => vi.clearAllMocks())

  it('says an automatic block lifts when the tab is paid', () => {
    renderProfile({
      id: 'mem-2', name: 'Alice', membership_number: '7', tab_balance: '12.50',
      tab_blocked: true, tab_block_auto: true, tab_blocked_at: '2026-12-10T06:10:00.000Z',
    })
    expect(screen.getByText('Blocked automatically on 10 Dec — lifts when the tab is paid')).toBeInTheDocument()
    expect(screen.queryByText('Tab blocked — cash or card only')).not.toBeInTheDocument()
  })

  it('words a block set by staff as before', () => {
    renderProfile({
      id: 'mem-3', name: 'Bob', membership_number: '8', tab_balance: '8.00',
      tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-01T20:00:00.000Z',
    })
    expect(screen.getByText('Tab blocked — cash or card only')).toBeInTheDocument()
  })
})

describe('MemberProfile — tab limit', () => {
  const withLimit = { ...EMPTY_TAB_MEMBER, tab_limit: 50 }

  beforeEach(() => {
    vi.clearAllMocks()
    canUnblockTabs.mockResolvedValue(false)
    setTabLimit.mockResolvedValue(undefined)
    useToastStore.setState({ toasts: [] })
  })

  it('shows nothing about limits to ordinary staff when the member has none', () => {
    renderProfile()
    expect(screen.queryByText('Tab Limit')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set limit' })).not.toBeInTheDocument()
  })

  it('shows an existing limit to ordinary staff, without the buttons', () => {
    renderProfile(withLimit)
    expect(screen.getByText('Tab Limit')).toBeInTheDocument()
    expect(screen.getByText('£50.00')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change limit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove limit' })).not.toBeInTheDocument()
  })

  it('offers Set limit to Admin and Nikki', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    expect(await screen.findByRole('button', { name: 'Set limit' })).toBeInTheDocument()
    expect(screen.getByText('No limit')).toBeInTheDocument()
    expect(canUnblockTabs).toHaveBeenCalledWith('staff-1')
  })

  it('sets a limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    const { onSettleTab } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(onSettleTab).toHaveBeenCalled())
    expect(setTabLimit).toHaveBeenCalledWith('mem-1', 50)
    expect(screen.getByText('£50.00')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change limit' })).toBeInTheDocument()
  })

  it('changes a limit, starting from the current one', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile(withLimit)
    fireEvent.click(await screen.findByRole('button', { name: 'Change limit' }))
    const input = screen.getByLabelText('New tab limit (£)')
    expect(input).toHaveValue(50)
    fireEvent.change(input, { target: { value: '75.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(setTabLimit).toHaveBeenCalledWith('mem-1', 75.5))
    expect(await screen.findByText('£75.50')).toBeInTheDocument()
  })

  it('removes a limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    const { onSettleTab } = renderProfile(withLimit)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove limit' }))
    await waitFor(() => expect(onSettleTab).toHaveBeenCalled())
    expect(setTabLimit).toHaveBeenCalledWith('mem-1', null)
    expect(screen.getByText('No limit')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Set limit' })).toBeInTheDocument()
  })

  it('accepts zero as a limit (nothing may go on the tab)', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(setTabLimit).toHaveBeenCalledWith('mem-1', 0))
  })

  it('will not save an empty or negative limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    const input = screen.getByLabelText('New tab limit (£)')
    fireEvent.submit(input.closest('form'))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a limit in pounds, for example 50')
    fireEvent.change(input, { target: { value: '-5' } })
    fireEvent.submit(input.closest('form'))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a limit in pounds, for example 50')
    expect(setTabLimit).not.toHaveBeenCalled()
  })

  it('says who can when the database refuses', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    canUnblockTabs.mockResolvedValue(true)
    setTabLimit.mockRejectedValue({ code: '42501', message: 'Only Admin or Nikki can set a tab limit' })
    const { onSettleTab } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(useToastStore.getState().toasts.map(t => t.message))
      .toContain('Only Admin or Nikki can set a tab limit — if that is you, sign out and sign in again with your PIN'))
    expect(onSettleTab).not.toHaveBeenCalled()
    expect(screen.getByText('No limit')).toBeInTheDocument()
    consoleError.mockRestore()
  })

  it('says to try again on any other failure', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    canUnblockTabs.mockResolvedValue(true)
    setTabLimit.mockRejectedValue(new Error('network'))
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(useToastStore.getState().toasts.map(t => t.message))
      .toContain('Could not save the tab limit — try again'))
    consoleError.mockRestore()
  })
})
