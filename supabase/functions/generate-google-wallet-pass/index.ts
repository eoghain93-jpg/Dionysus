// generate-google-wallet-pass
//
// Builds a Google Wallet "Save to Wallet" link for a member's card: their
// stamps, level and tab in the till's look (see _shared/walletCard.js).
// Google registers the card on first save; after that sync-wallet-pass
// keeps it up to date.
//
// Request:  POST { member_id: string }
// Response: { saveUrl: string } — frontend redirects/opens this URL
//
// Env: GOOGLE_WALLET_ISSUER_ID, GOOGLE_WALLET_SERVICE_ACCOUNT_JSON,
//      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { walletEnv, loadCardData, googleSaveUrl } from '../_shared/googleWallet.ts'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  let body: { member_id?: string }
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON body' }, 400) }
  if (!body.member_id) return json({ error: 'member_id required' }, 400)

  const env = walletEnv()
  if (!env) return json({ error: 'Wallet env not configured' }, 500)

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const card = await loadCardData(supabase, body.member_id)
  if (!card) return json({ error: 'Member not found' }, 404)

  return json({ saveUrl: await googleSaveUrl(env, card.member, card.loyalty) })
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  })
}
