// src/stores/tillStore.js
import { create } from 'zustand'
import { getPromoDiscount } from '../lib/promos'

/**
 * Pricing for the "N for the price of N-1" bottle deal: the single cheapest
 * unit is free, with the discount spread evenly across every unit so there is
 * no editable £0 freebie line. Pure and exported so the modal preview and the
 * order use ONE source of truth — the "Add to Order — £X" label can never
 * disagree with what the cart actually charges. `total` is unitPrice × count
 * (what the order sums to), which for equal-priced bottles is exactly the
 * price of N-1 (5 × £5.25 → £4.20/unit → £21.00).
 *
 * When `useMemberPrice` is true (a member is on the sale), the deal is worked
 * out from member prices so members get the deal off THEIR price, not standard.
 */
export function bottleBundlePricing(selected, useMemberPrice = false) {
  if (!selected?.length) return { unitPrice: 0, total: 0 }
  const priceOf = p => (useMemberPrice && p.member_price != null ? p.member_price : p.standard_price)
  const prices = selected.map(priceOf)
  const cheapest = Math.min(...prices)
  const bundleTotal = prices.reduce((sum, p) => sum + p, 0) - cheapest
  const unitPrice = Number((bundleTotal / selected.length).toFixed(2))
  const total = Number((unitPrice * selected.length).toFixed(2))
  return { unitPrice, total }
}

/**
 * Resolve the price a single product sells at, plus which discount won, given
 * the active member state and the winning promo discount. ONE source of truth
 * shared by addItem (what the cart charges) and ProductGrid (what the tile
 * shows + whether the PROMO tag appears), so the two can never drift apart.
 *
 * Stacking: when a member is on the sale AND a promo applies, the promo's
 * discount also comes off the member price — the same % for a percentage promo,
 * the same £ for a fixed-amount promo. The lowest resulting price wins.
 *
 * @param {object}      args.product   - needs standard_price
 * @param {number|null} args.memberPrice - member price if a member is on the sale, else null
 * @param {object|null} args.promo     - getPromoDiscount() result, or null
 * @returns {{ price: number, promo_price_applied: boolean, member_price_applied: boolean }}
 */
export function resolveSalePrice({ product, memberPrice, promo }) {
  const standardPrice = product.standard_price
  const promoPrice = promo?.price ?? null

  const candidates = [standardPrice]
  if (memberPrice != null) candidates.push(memberPrice)
  let memberPromoPrice = null
  if (promoPrice != null) {
    candidates.push(promoPrice)
    if (memberPrice != null) {
      const stacked = promo.discount_type === 'percentage'
        ? memberPrice * (1 - promo.discount_value / 100)
        : memberPrice - (standardPrice - promoPrice)
      memberPromoPrice = Math.max(0, Number(stacked.toFixed(2)))
      candidates.push(memberPromoPrice)
    }
  }
  const price = Math.min(...candidates)

  // A promo was applied if the winning price came from the promo — either the
  // plain promo price (non-member) or the member-stacked promo price.
  const promo_price_applied = promoPrice != null && (price === promoPrice || price === memberPromoPrice)
  const member_price_applied = !promo_price_applied && memberPrice != null && price === memberPrice
  return { price, promo_price_applied, member_price_applied }
}

/**
 * What a drink bought for staff costs on the current sale: the member price
 * when a member is on the sale or members-only mode is on, else standard.
 * Shared by the store (what is charged) and the One for Staff pop-up (what is
 * shown) so the two cannot disagree.
 */
export function staffCreditPrice(product, { activeMember, membersOnlyMode }) {
  const useMember = !!(activeMember || membersOnlyMode) && product.member_price != null
  return {
    price: useMember ? product.member_price : product.standard_price,
    member_price_applied: useMember,
  }
}

/**
 * Put a reward line back to a line that is paid for, at the price it had
 * before the reward was put on it. Used whenever the reward can no longer
 * stand: the member is taken off the sale, or the database refuses it.
 */
export function withoutRewards(items) {
  if (!items.some(i => i.reward)) return items
  const out = []
  for (const i of items) {
    if (!i.reward) { out.push(i); continue }
    const { reward_value, reward_restore, ...line } = i
    delete line.reward
    delete line.line_id
    const restored = {
      ...line,
      ...reward_restore,
      name: reward_restore?.name ?? line.name,
      unit_price: reward_value,
      subtotal: reward_value * line.quantity,
    }
    // Back onto the plain line it was taken from, when that is still there
    // at the same price; otherwise it is a plain line of its own.
    const at = out.findIndex(o => o.product_id === restored.product_id && !o.line_id && !o.bundle_price_applied
      && o.unit_price === restored.unit_price)
    if (at >= 0) {
      const quantity = out[at].quantity + restored.quantity
      out[at] = { ...out[at], quantity, subtotal: quantity * out[at].unit_price }
    } else {
      out.push(restored)
    }
  }
  return out
}

const newParkId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.round(Math.random() * 1e9)}`)

export const useTillStore = create((set, get) => ({
  orderItems: [],
  activeMember: null,
  activePromos: [],
  // Event mode: when true, every sale gets member pricing without needing
  // an individual member identified. Used for members-only events (sport
  // days etc.) where the door staff have already verified everyone in the
  // building is a member. Auto-reset on staff change in TillPage.
  membersOnlyMode: false,
  // How long the active member's tab has gone unpaid ({ days, overdue }),
  // looked up by TillPage when a member with a tab is put on the sale.
  activeMemberTab: null,
  // Orders set aside mid-sale ({ id, label, items, member, memberTab }).
  parkedOrders: [],
  parkSeq: 1,
  // The last completed sale ({ items, member, total, paymentMethod }), kept
  // for the "Sale complete" note and the "Same again" button.
  lastSale: null,

  // The active member's stamp card, status and rewards (member_loyalty),
  // looked up by TillPage. null: not looked up, offline, or not in the scheme.
  activeMemberLoyalty: null,

  // A reward belongs to the member it was put on for: when the member on
  // the sale changes or is removed, a reward line goes back to full price.
  setActiveMember: (member) => set(state => ({
    activeMember: member,
    activeMemberTab: null,
    activeMemberLoyalty: state.activeMember?.id === member?.id ? state.activeMemberLoyalty : null,
    orderItems: state.activeMember?.id === member?.id ? state.orderItems : withoutRewards(state.orderItems),
  })),
  clearMember: () => set(state => ({
    activeMember: null, activeMemberTab: null, activeMemberLoyalty: null,
    orderItems: withoutRewards(state.orderItems),
  })),
  setActiveMemberTab: (activeMemberTab) => set({ activeMemberTab }),
  setActiveMemberLoyalty: (activeMemberLoyalty) => set({ activeMemberLoyalty }),

  /**
   * Pay for ONE unit of an order line with the member's loyalty reward. The
   * unit moves to its own £0.00 line, which remembers what it would have
   * cost (reward_value) so the reward can be recorded, or undone. One reward
   * a sale. `item` is the line itself (lines can share a key). Nothing is
   * written to the database until the sale is paid (TillPage.handleCheckout).
   */
  applyReward: (item) => {
    const { orderItems } = get()
    if (!orderItems.includes(item) || orderItems.some(i => i.reward)) return false
    if (item.reward || item.bundle_price_applied || item.staff_credit_for) return false
    const rest = item.quantity > 1
      ? [{ ...item, quantity: item.quantity - 1, subtotal: (item.quantity - 1) * item.unit_price }]
      : []
    const rewardLine = {
      line_id: `reward:${newParkId()}`,
      product_id: item.product_id,
      name: `${item.name} (reward)`,
      quantity: 1,
      unit_price: 0,
      subtotal: 0,
      member_price_applied: false,
      promo_price_applied: false,
      reward: true,
      reward_value: item.unit_price,
      reward_restore: {
        name: item.name,
        member_price_applied: !!item.member_price_applied,
        promo_price_applied: !!item.promo_price_applied,
      },
    }
    set({ orderItems: [...orderItems.flatMap(i => (i === item ? rest : [i])), rewardLine] })
    return true
  },

  /** Charge for the reward line after all (see withoutRewards). */
  removeReward: () => set(state => ({ orderItems: withoutRewards(state.orderItems) })),
  setMembersOnlyMode: (value) => set({ membersOnlyMode: !!value }),

  loadPromos: async (fetchFn) => {
    try {
      const promos = await fetchFn()
      set({ activePromos: promos })
    } catch (err) {
      console.error('Failed to load promotions:', err)
    }
  },

  addItem: (product, now = new Date()) => {
    const { orderItems, activeMember, activePromos, membersOnlyMode } = get()

    // Member pricing applies when EITHER an individual member is active OR the
    // till is in event-wide members-only mode. resolveSalePrice is shared with
    // ProductGrid so the cart charge always matches the tile.
    const memberPrice = (activeMember || membersOnlyMode) ? product.member_price : null
    const promo = getPromoDiscount(product, activePromos, now)
    const { price, promo_price_applied, member_price_applied } =
      resolveSalePrice({ product, memberPrice, promo })

    // Merge ONLY with a plain line for this product. Staff-credit lines
    // (line_id) and bundle lines (bundle_price_applied) share the same
    // product_id but are different sales — merging into them would bank
    // phantom staff credits / reprice bundle items.
    const isPlain = i => i.product_id === product.id && !i.line_id && !i.bundle_price_applied
    const existing = orderItems.find(isPlain)
    if (existing) {
      set({
        orderItems: orderItems.map(i =>
          isPlain(i)
            ? { ...i, quantity: i.quantity + 1, subtotal: (i.quantity + 1) * price }
            : i
        )
      })
    } else {
      set({
        orderItems: [...orderItems, {
          product_id: product.id,
          name: product.name,
          quantity: 1,
          unit_price: price,
          member_price_applied,
          promo_price_applied,
          subtotal: price,
        }]
      })
    }
  },

  /**
   * Add a fixed-price bundle to the order. Each product in the list gets a
   * line item priced at bundleTotal/N. Identical spirits in the same bundle
   * collapse into one line with quantity. Bundle items never merge with
   * existing standard-price items for the same product — the price differs,
   * so they stay as separate lines for receipt clarity.
   */
  addBundleItems: (productList, bundleTotal) => {
    if (!productList?.length) return
    const unitPrice = Number((bundleTotal / productList.length).toFixed(2))
    const groups = productList.reduce((acc, product) => {
      const existing = acc.find(g => g.product.id === product.id)
      if (existing) existing.qty++
      else acc.push({ product, qty: 1 })
      return acc
    }, [])
    const newItems = groups.map(({ product, qty }) => ({
      product_id: product.id,
      name: product.name,
      quantity: qty,
      unit_price: unitPrice,
      member_price_applied: false,
      promo_price_applied: false,
      bundle_price_applied: true,
      subtotal: Number((unitPrice * qty).toFixed(2)),
    }))
    set(state => ({ orderItems: [...state.orderItems, ...newItems] }))
  },

  /**
   * Add a "5 for the price of 4" bottle deal to the order.
   *
   * "Price of 4" = the customer pays for everything except the single cheapest
   * bottle in the selection (with 5 equally-priced bottles that's exactly four
   * bottles' worth). The discount is spread evenly across the lines rather than
   * zeroing one line, so there is no editable £0 freebie a customer could nudge
   * up — every line shows the same blended unit price and the order total is
   * the price of 4.
   *
   * Identical bottles collapse into one line with quantity. Each call gets its
   * own unique line_id per line so running the deal twice (e.g. 10 bottles)
   * keeps the runs as separate, independently-editable lines instead of two
   * lines colliding on product_id in the order panel. Bundle lines never merge
   * with a plain grid tap for the same product (the price differs).
   *
   * Generic for any selection size: charges for all but the cheapest unit.
   */
  addBottleBundle: (selected) => {
    if (!selected?.length) return
    // A member on the sale (individually or via members-only mode) gets the
    // deal worked out from member prices.
    const { activeMember, membersOnlyMode } = get()
    const useMember = !!(activeMember || membersOnlyMode)
    const { unitPrice } = bottleBundlePricing(selected, useMember)

    const groups = selected.reduce((acc, product) => {
      const existing = acc.find(g => g.product.id === product.id)
      if (existing) existing.qty++
      else acc.push({ product, qty: 1 })
      return acc
    }, [])

    const newLineId = () =>
      (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.round(Math.random() * 1e9)}`)

    const newItems = groups.map(({ product, qty }) => ({
      line_id: `bundle:${newLineId()}`,
      product_id: product.id,
      name: product.name,
      quantity: qty,
      unit_price: unitPrice,
      member_price_applied: false,
      promo_price_applied: false,
      bundle_price_applied: true,
      subtotal: Number((unitPrice * qty).toFixed(2)),
    }))
    set(state => ({ orderItems: [...state.orderItems, ...newItems] }))
  },

  /**
   * Add a drink bought FOR a staff member ("one in for yourself" tip).
   * Priced like the rest of the sale: the member price when a member is on
   * the sale (individually or via members-only mode), otherwise standard.
   * Promos do not apply to gifts. Never merged with the buyer's own line for
   * the same product, so the receipt and the order_items flag stay
   * unambiguous. The line carries staff_credit_for; the
   * create_order_with_items RPC banks one staff_drink_credits row per unit
   * and skips the sale stock movement (stock leaves when the drink is
   * poured at redemption, not when it's paid for).
   */
  addStaffCreditItem: (product, staffMember) => {
    const line_id = `credit:${staffMember.id}:${product.id}`
    const { price, member_price_applied } = staffCreditPrice(product, get())
    set(state => {
      const existing = state.orderItems.find(i => i.line_id === line_id)
      if (existing) {
        // Keep the line at the price it was first added at.
        return {
          orderItems: state.orderItems.map(i =>
            i.line_id === line_id
              ? { ...i, quantity: i.quantity + 1, subtotal: (i.quantity + 1) * i.unit_price }
              : i
          )
        }
      }
      return {
        orderItems: [...state.orderItems, {
          line_id,
          product_id: product.id,
          name: product.name,
          quantity: 1,
          unit_price: price,
          member_price_applied,
          promo_price_applied: false,
          staff_credit_for: staffMember.id,
          staff_credit_name: staffMember.name,
          subtotal: price,
        }]
      }
    })
  },

  // Lines are keyed by line_id when present (staff credit lines), falling
  // back to product_id for regular lines — a credit line and a normal line
  // for the same product must be removable independently.
  removeItem: (key) =>
    set(state => ({ orderItems: state.orderItems.filter(i => (i.line_id ?? i.product_id) !== key) })),

  updateQuantity: (key, quantity) => {
    if (quantity <= 0) {
      set(state => ({ orderItems: state.orderItems.filter(i => (i.line_id ?? i.product_id) !== key) }))
    } else {
      set(state => ({
        orderItems: state.orderItems.map(i =>
          // A reward covers one item: its line never goes above 1.
          (i.line_id ?? i.product_id) === key && !i.reward
            ? { ...i, quantity, subtotal: quantity * i.unit_price }
            : i
        )
      }))
    }
  },

  /**
   * Take ONE unit back off the plain line for a product — the undo for a
   * grid tap. Only the plain line: bundle and staff-credit lines for the same
   * product are separate sales and are left alone.
   */
  removeOne: (productId) =>
    set(state => {
      const isPlain = i => i.product_id === productId && !i.line_id && !i.bundle_price_applied
      return {
        orderItems: state.orderItems
          .map(i => isPlain(i)
            ? { ...i, quantity: i.quantity - 1, subtotal: (i.quantity - 1) * i.unit_price }
            : i)
          .filter(i => i.quantity > 0),
      }
    }),

  /**
   * Set the current order aside (customer gone to find their wallet) so the
   * next customer can be served. The order keeps its lines, prices and member
   * exactly as they were, and comes back with resumeOrder.
   */
  parkOrder: () => {
    const { orderItems, activeMember, activeMemberTab, parkedOrders, parkSeq } = get()
    if (orderItems.length === 0) return
    set({
      parkedOrders: [...parkedOrders, {
        id: newParkId(),
        label: activeMember ? activeMember.name.split(' ')[0] : `Order ${parkSeq}`,
        items: orderItems,
        member: activeMember,
        memberTab: activeMemberTab,
      }],
      parkSeq: activeMember ? parkSeq : parkSeq + 1,
      orderItems: [],
      activeMember: null,
      activeMemberTab: null,
      activeMemberLoyalty: null,
    })
  },

  /**
   * Bring a parked order back onto the till. Whatever is on the till right
   * now is parked in its place, so nothing is ever thrown away by a swap.
   */
  resumeOrder: (id) => {
    const parked = get().parkedOrders.find(p => p.id === id)
    if (!parked) return
    get().parkOrder()
    set(state => ({
      parkedOrders: state.parkedOrders.filter(p => p.id !== id),
      orderItems: parked.items,
      activeMember: parked.member,
      activeMemberTab: parked.memberTab,
      activeMemberLoyalty: null,
    }))
  },

  setLastSale: (lastSale) => set({ lastSale }),

  /**
   * "Same again": rebuild the last completed sale as a new order. Plain lines
   * go back through addItem so they are priced as of NOW (a promo may have
   * started or ended since); bundle lines keep their deal price. Drinks bought
   * for staff are not repeated — that is a fresh decision each round.
   */
  repeatLastSale: (products, now = new Date()) => {
    const { lastSale } = get()
    if (!lastSale) return
    set({ orderItems: [], activeMember: lastSale.member ?? null, activeMemberTab: null, activeMemberLoyalty: null })
    // A reward is not repeated: the item comes back at its normal price.
    for (const item of lastSale.items) {
      if (item.staff_credit_for) continue
      if (item.bundle_price_applied) {
        set(state => ({
          orderItems: [...state.orderItems, item.line_id ? { ...item, line_id: `bundle:${newParkId()}` } : item],
        }))
        continue
      }
      const product = products.find(p => p.id === item.product_id)
      if (!product) continue
      for (let n = 0; n < item.quantity; n++) get().addItem(product, now)
    }
  },

  clearOrder: () => set({ orderItems: [], activeMember: null, activeMemberTab: null, activeMemberLoyalty: null }),

  getTotal: () => get().orderItems.reduce((sum, i) => sum + i.subtotal, 0),
}))
