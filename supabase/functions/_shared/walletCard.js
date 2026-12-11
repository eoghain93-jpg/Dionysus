// What goes on a member's wallet card, worked out from their member row and
// their loyalty standing (member_loyalty, see 20261211120000_loyalty.sql).
//
// Pure: no network, no Deno, no keys. Plain JavaScript so the till's test
// runner can test it too (src/lib/walletCard.test.js). The functions that
// sign and send it are in googleWallet.ts.
//
// The look is the till's: near-black card, the level's colour on the stamp
// strip (public/wallet/strip-<level>-<n>.png, drawn by
// scripts/make-wallet-strips.mjs). No club logo, on purpose.

export const CARD_TITLE = 'The Fairmile Sports & Social Club'
export const CARD_BACKGROUND = '#121314'
// Bump when the class (the card's layout) changes: Google keeps the first
// class it was given under an id, and a saved card keeps its class.
export const CLASS_SUFFIX = 'fairmile-membership-v2'
export const ASSET_BASE = 'https://club-epos.vercel.app/wallet'

export const LEVEL_LABELS = { member: 'Member', regular: 'Regular', local: 'Local', legend: 'Legend' }

const money = n => `£${(Number(n) || 0).toFixed(2)}`
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const text = value => ({ defaultValue: { language: 'en-GB', value } })

/** "9 Jan" from a YYYY-MM-DD day. */
function shortDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

const levelOf = loyalty => (LEVEL_LABELS[loyalty?.status] ? loyalty.status : 'member')

/** The strip picture for this standing: the reward one while a drink is waiting. */
export function stripFile(loyalty) {
  const level = levelOf(loyalty)
  if (Number(loyalty.rewards_available) > 0) return `strip-${level}-reward.png`
  const stamps = Math.max(0, Math.min(10, Math.round(Number(loyalty.stamps) || 0)))
  return `strip-${level}-${stamps}.png`
}

/** One line on what the member is working towards on their card. */
export function rewardLine(loyalty) {
  if (Number(loyalty.rewards_available) > 0) {
    const until = loyalty.next_expiry ? `, use by ${shortDay(loyalty.next_expiry)}` : ''
    return `A drink on us is ready${until}`
  }
  if (Number(loyalty.rewards_pending) > 0) return 'Card complete. Your drink is ready from tomorrow'
  return `${plural(Number(loyalty.to_go) || 0, 'more visit')} to a drink on us`
}

/** One line on their level: what keeps it, or what the next one takes. */
export function levelLine(loyalty) {
  const label = LEVEL_LABELS[levelOf(loyalty)]
  if (loyalty.status_at_risk && Number(loyalty.keep_visits_needed) > 0 && loyalty.keep_by) {
    return `${plural(Number(loyalty.keep_visits_needed), 'more visit')} by ${shortDay(loyalty.keep_by)} to stay a ${label}`
  }
  if (!loyalty.next_status) return 'Top level. Keep it up'
  const more = Math.max(1, (Number(loyalty.next_status_visits) || 0) - (Number(loyalty.visits_in_window) || 0))
  return `${plural(more, 'more visit')} to ${LEVEL_LABELS[loyalty.next_status] ?? 'the next level'}`
}

const field = id => ({ firstValue: { fields: [{ fieldPath: `object.textModulesData['${id}']` }] } })

/** The card's layout, shared by every member's card. */
export function googleClass(issuerId) {
  return {
    id: `${issuerId}.${CLASS_SUFFIX}`,
    classTemplateInfo: {
      cardTemplateOverride: {
        cardRowTemplateInfos: [
          { threeItems: { startItem: field('stamps'), middleItem: field('level'), endItem: field('tab') } },
          { twoItems: { startItem: field('reward'), endItem: field('levelup') } },
        ],
      },
    },
  }
}

/**
 * One member's card.
 *   member   { id, name, membership_number, membership_tier, tab_balance }
 *   loyalty  member_loyalty's answer, or null (staff, or the scheme is not
 *            in this database yet): a plain membership card then.
 */
export function googleObject({ issuerId, member, loyalty, assetBase = ASSET_BASE }) {
  const inScheme = !!loyalty && loyalty.eligible === true
  const label = member.membership_tier === 'staff' ? 'Staff' : inScheme ? LEVEL_LABELS[levelOf(loyalty)] : 'Member'
  const modules = [
    { id: 'level', header: 'Level', body: label },
    { id: 'tab', header: 'Tab', body: money(member.tab_balance) },
  ]
  if (inScheme) {
    modules.unshift({ id: 'stamps', header: 'Stamps', body: `${loyalty.stamps} of ${loyalty.stamps_per_card}` })
    modules.push(
      { id: 'reward', header: 'Your card', body: rewardLine(loyalty) },
      { id: 'levelup', header: 'Level up', body: levelLine(loyalty) },
      {
        id: 'how',
        header: 'How it works',
        body: `Spend over ${money(loyalty.min_spend)} in a day to collect a stamp, one a day. `
          + `Fill the card for a drink on us, up to ${money(loyalty.reward_max_value)}. `
          + 'Come in more often to level up.',
      },
    )
    if (loyalty.tab_limit !== null && loyalty.tab_limit !== undefined) {
      modules.push({ id: 'tablimit', header: 'Tab limit at your level', body: money(loyalty.tab_limit) })
    }
  }
  return {
    // "-v2": a card saved under the old layout keeps its old object, so the
    // new card needs an id of its own.
    id: `${issuerId}.${member.id}-v2`,
    classId: `${issuerId}.${CLASS_SUFFIX}`,
    state: 'ACTIVE',
    cardTitle: text(CARD_TITLE),
    header: text(member.name),
    subheader: text(`${label} · ${member.membership_number}`),
    hexBackgroundColor: CARD_BACKGROUND,
    barcode: { type: 'QR_CODE', value: member.membership_number, alternateText: member.membership_number },
    textModulesData: modules,
    ...(inScheme ? {
      heroImage: {
        sourceUri: { uri: `${assetBase}/${stripFile(loyalty)}` },
        contentDescription: text(`Stamp card: ${loyalty.stamps} of ${loyalty.stamps_per_card}`),
      },
    } : {}),
  }
}
