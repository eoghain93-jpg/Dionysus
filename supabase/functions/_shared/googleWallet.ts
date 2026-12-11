// Google Wallet: signing a "save to wallet" link, and updating a card a
// member has already saved. What goes ON the card is in walletCard.js.
//
// Env (both needed):
//   GOOGLE_WALLET_ISSUER_ID             numeric id from pay.google.com
//   GOOGLE_WALLET_SERVICE_ACCOUNT_JSON  the service account key file, as text

import { create as createJwt, getNumericDate } from 'https://deno.land/x/djwt@v3.0.2/mod.ts'
import { googleClass, googleObject } from './walletCard.js'

export type ServiceAccount = { client_email: string; private_key: string }
export type WalletEnv = { issuerId: string; serviceAccount: ServiceAccount }

/** The two settings, or null when Google Wallet is not set up here. */
export function walletEnv(): WalletEnv | null {
  const issuerId = Deno.env.get('GOOGLE_WALLET_ISSUER_ID')
  const saJson = Deno.env.get('GOOGLE_WALLET_SERVICE_ACCOUNT_JSON')
  if (!issuerId || !saJson) return null
  try {
    const serviceAccount = JSON.parse(saJson) as ServiceAccount
    if (!serviceAccount.client_email || !serviceAccount.private_key) return null
    return { issuerId, serviceAccount }
  } catch {
    return null
  }
}

/**
 * The member row and loyalty standing a card is built from. loyalty is null
 * when it cannot be read (the scheme's migration not applied yet): the card
 * is then a plain membership card rather than an error.
 */
// deno-lint-ignore no-explicit-any
export async function loadCardData(supabase: any, memberId: string) {
  const { data: member, error } = await supabase
    .from('members')
    .select('id, name, membership_number, membership_tier, tab_balance, email')
    .eq('id', memberId)
    .single()
  if (error || !member) return null
  let loyalty = null
  try {
    const res = await supabase.rpc('member_loyalty', { p_member_id: memberId })
    if (!res.error) loyalty = res.data
  } catch { /* plain card */ }
  return { member, loyalty }
}

/** The link a member taps to add their card to Google Wallet. */
// deno-lint-ignore no-explicit-any
export async function googleSaveUrl(env: WalletEnv, member: any, loyalty: any): Promise<string> {
  const key = await importRsaPrivateKey(env.serviceAccount.private_key)
  const jwt = await createJwt({ alg: 'RS256', typ: 'JWT' }, {
    iss: env.serviceAccount.client_email,
    aud: 'google',
    typ: 'savetowallet',
    iat: getNumericDate(0),
    payload: {
      genericClasses: [googleClass(env.issuerId)],
      genericObjects: [googleObject({ issuerId: env.issuerId, member, loyalty })],
    },
  }, key)
  return `https://pay.google.com/gp/v/save/${jwt}`
}

/**
 * Bring a saved card up to date. Answers:
 *   'updated'    the card on their phone now shows the new stamps, level, tab
 *   'not_saved'  this member has not added the new card to Google Wallet
 * Throws on anything else Google says.
 */
// deno-lint-ignore no-explicit-any
export async function updateGoogleCard(env: WalletEnv, member: any, loyalty: any): Promise<'updated' | 'not_saved'> {
  const object = googleObject({ issuerId: env.issuerId, member, loyalty })
  const token = await accessToken(env.serviceAccount)
  const res = await fetch(
    `https://walletobjects.googleapis.com/walletobjects/v1/genericObject/${encodeURIComponent(object.id)}`,
    {
      // PUT, not PATCH: the whole card is replaced, so a row that no longer
      // applies (the strip picture on a card that left the scheme) goes.
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(object),
    },
  )
  if (res.status === 404) return 'not_saved'
  if (!res.ok) throw new Error(`Google Wallet answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
  return 'updated'
}

/** A short-lived token for the Wallet API, from the service account key. */
async function accessToken(sa: ServiceAccount): Promise<string> {
  const key = await importRsaPrivateKey(sa.private_key)
  const assertion = await createJwt({ alg: 'RS256', typ: 'JWT' }, {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/wallet_object.issuer',
    aud: 'https://oauth2.googleapis.com/token',
    iat: getNumericDate(0),
    exp: getNumericDate(600),
  }, key)
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body.access_token) throw new Error(`Google sign-in for Wallet failed (${res.status})`)
  return body.access_token
}

async function importRsaPrivateKey(pem: string): Promise<CryptoKey> {
  const cleaned = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s+/g, '')
  const der = Uint8Array.from(atob(cleaned), (c) => c.charCodeAt(0))
  return await crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
}
