// sync-wallet-pass
//
// Brings a member's saved wallet card up to date with their stamps, level
// and tab. The till calls it after a sale with a member on it; nothing
// waits for the answer and a failure here never touches the sale.
//
// Google Wallet only for now. (The Apple card is still made by
// walletwallet.dev and does not update; our own Apple card will be added
// here.)
//
// Request:  POST { member_id: string }
// Response: { google: 'updated' | 'not_saved' | 'not_configured' }
//
// Env: GOOGLE_WALLET_ISSUER_ID, GOOGLE_WALLET_SERVICE_ACCOUNT_JSON,
//      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { walletEnv, loadCardData, updateGoogleCard } from '../_shared/googleWallet.ts'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-staff-session, x-app-build',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  let body: { member_id?: string }
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON body' }, 400) }
  if (!body.member_id) return json({ error: 'member_id required' }, 400)

  const env = walletEnv()
  if (!env) return json({ google: 'not_configured' })

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const card = await loadCardData(supabase, body.member_id)
  if (!card) return json({ error: 'Member not found' }, 404)

  try {
    return json({ google: await updateGoogleCard(env, card.member, card.loyalty) })
  } catch (err) {
    console.error('sync-wallet-pass:', err)
    return json({ error: 'Could not update the card' }, 502)
  }
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  })
}
