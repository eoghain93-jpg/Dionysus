import { create } from 'zustand'
import { supabase } from '../lib/supabase'

export const useAuthStore = create((set) => ({
  session: null,
  member: null,
  loading: true,

  init: async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (session) {
        const member = await fetchMember(session.user.id)
        set({ session, member, loading: false })
      } else {
        set({ session: null, member: null, loading: false })
      }
    } finally {
      // Always clear loading even if getSession() fails
      set((state) => state.loading ? { loading: false } : {})
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (_event, session) => {
      if (session) {
        const member = await fetchMember(session.user.id)
        set({ session, member })
      } else {
        set({ session: null, member: null })
      }
    })
    return subscription
  },

  signOut: async () => {
    await supabase.auth.signOut()
    set({ session: null, member: null })
  },
}))

const MEMBER_FIELDS = 'id, name, membership_number, membership_tier, tab_balance, email'

async function fetchMember(authUserId) {
  const read = columns => supabase
    .from('members')
    .select(columns)
    .eq('auth_user_id', authUserId)
    .single()

  // tab_blocked / tab_block_auto drive the one line on My Tab. This app can
  // be deployed before the database has tab_block_auto: any failure of the
  // fuller read is retried with the columns that have always been there,
  // so a member is never locked out of the app over a missing column.
  const full = await read(`${MEMBER_FIELDS}, tab_blocked, tab_block_auto`)
  if (!full.error) return full.data
  const { data } = await read(MEMBER_FIELDS)
  return data
}
