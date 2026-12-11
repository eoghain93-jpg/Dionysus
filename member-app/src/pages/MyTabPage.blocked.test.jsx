import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import MyTabPage from './MyTabPage'

const state = vi.hoisted(() => ({ member: null }))

vi.mock('../stores/authStore', () => ({
  useAuthStore: () => ({ member: state.member }),
}))

vi.mock('../lib/supabase', () => ({
  supabase: { functions: { invoke: vi.fn() } },
}))

function renderPage(member) {
  state.member = member
  return render(<MemoryRouter><MyTabPage /></MemoryRouter>)
}

describe('MyTabPage — blocked tab', () => {
  it('tells a member whose tab was blocked automatically that paying lifts it', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 12.5, tab_blocked: true, tab_block_auto: true })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your tab is blocked until it is paid in full. It unblocks by itself as soon as you pay.')
    expect(screen.getByRole('button', { name: /pay/i })).toBeInTheDocument()
  })

  it('sends a member whose tab staff blocked to the bar', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 0, tab_blocked: true, tab_block_auto: false })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your tab is blocked. Please speak to a member of staff at the bar.')
    expect(screen.queryByText('Your tab is all clear!')).not.toBeInTheDocument()
  })

  it('says nothing about blocks when the tab is not blocked', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 12.5 })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
