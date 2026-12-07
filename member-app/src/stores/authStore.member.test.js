import { describe, it, expect, vi, beforeEach } from 'vitest'

const { select, single } = vi.hoisted(() => ({ select: vi.fn(), single: vi.fn() }))

vi.mock('../lib/supabase', () => {
  const chain = { select, eq: () => chain, single }
  select.mockImplementation(() => chain)
  return {
    supabase: {
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: 'auth-1' } } } }),
        onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } }),
      },
      from: vi.fn(() => chain),
    },
  }
})

import { useAuthStore } from './authStore'

const BASE = 'id, name, membership_number, membership_tier, tab_balance, email'

beforeEach(() => {
  select.mockClear()
  single.mockReset()
  useAuthStore.setState({ session: null, member: null, loading: true })
})

describe('authStore — loading the member row', () => {
  it('reads whether the tab is blocked, and whether that block is automatic', async () => {
    single.mockResolvedValue({
      data: { id: 'm1', name: 'Jane', tab_balance: 12.5, tab_blocked: true, tab_block_auto: true },
      error: null,
    })
    await useAuthStore.getState().init()
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(`${BASE}, tab_blocked, tab_block_auto`)
    expect(useAuthStore.getState().member).toMatchObject({ id: 'm1', tab_blocked: true, tab_block_auto: true })
  })

  it('still signs the member in on a database that does not have the new column yet', async () => {
    single
      .mockResolvedValueOnce({ data: null, error: { code: '42703', message: 'column members.tab_block_auto does not exist' } })
      .mockResolvedValueOnce({ data: { id: 'm1', name: 'Jane', tab_balance: 12.5 }, error: null })
    await useAuthStore.getState().init()
    expect(select).toHaveBeenCalledTimes(2)
    expect(select).toHaveBeenLastCalledWith(BASE)
    expect(useAuthStore.getState().member).toMatchObject({ id: 'm1', name: 'Jane' })
  })
})
