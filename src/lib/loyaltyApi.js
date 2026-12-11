// The two database calls behind the loyalty card. Rules and wording are in
// loyalty.js.
import { supabase } from './supabase'

/**
 * Where a member stands, or null when there is nothing to show: the member
 * is not in the scheme (staff), the till is ahead of the database update,
 * or the lookup failed. Never throws: a sale must never wait on this.
 */
export async function fetchMemberLoyalty(memberId) {
  if (!memberId) return null
  try {
    const { data, error } = await supabase.rpc('member_loyalty', { p_member_id: memberId })
    if (error || !data || data.eligible !== true) return null
    return data
  } catch {
    return null
  }
}

/**
 * Use one of the member's rewards on an item. Throws when the database
 * refuses (no reward to use, item over the limit) or cannot be reached; the
 * till then charges for the item as normal. Returns the standing afterwards.
 */
export async function redeemLoyaltyReward({ id, memberId, orderId, productId, value, staffId, tillId }) {
  const { data, error } = await supabase.rpc('redeem_loyalty_reward', {
    p_id: id,
    p_member_id: memberId,
    p_order_id: orderId,
    p_product_id: productId,
    p_value: value,
    p_staff_id: staffId ?? null,
    p_till_id: tillId ?? null,
  })
  if (error) throw error
  return data
}

/**
 * Tell the wallet card on the member's phone to catch up (stamps, level,
 * tab) after something changed. Fire and forget: answers nothing, never
 * throws, and is never waited for, so a slow or missing card service
 * (the sync-wallet-pass function) cannot hold up the till.
 */
export function syncWalletCard(memberId) {
  if (!memberId) return
  try {
    Promise.resolve(supabase.functions.invoke('sync-wallet-pass', { body: { member_id: memberId } })).catch(() => {})
  } catch { /* the card catches up on the next sale */ }
}
