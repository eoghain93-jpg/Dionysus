// Draws the stamp-strip pictures the wallet card shows (public/wallet/).
//
//   node scripts/make-wallet-strips.mjs <path to Bricolage Grotesque .woff2>
//
// One PNG per level and stamp count (strip-<level>-<0..10>.png) and one per
// level for "reward ready" (strip-<level>-reward.png), 1032 x 336, the size
// Google Wallet asks for a hero image. Colours and type are the till's
// (src/index.css) and the levels' (src/lib/loyalty.js STATUS_COLOURS).
//
// Needs Playwright with Chromium, which is not a dependency of this repo:
// run it wherever that is installed. The PNGs are committed, so this only
// needs running again when the look changes.
import { readFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'

// require, not import, so a Playwright installed globally (NODE_PATH) is found.
const { chromium } = createRequire(import.meta.url)('playwright')

const fontPath = process.argv[2]
if (!fontPath) { console.error('usage: node scripts/make-wallet-strips.mjs <font.woff2>'); process.exit(1) }
const font = readFileSync(fontPath).toString('base64')

const LEVELS = { member: '#2ED3E6', regular: '#FFC533', local: '#A98BFF', legend: '#FF6B8E' }
const W = 1032, H = 336, PER_CARD = 10

const page = (colour, body) => `<!doctype html><html><head><style>
@font-face { font-family: B; src: url(data:font/woff2;base64,${font}) format('woff2'); font-weight: 200 800; }
* { box-sizing: border-box; margin: 0 }
body { width: ${W}px; height: ${H}px; background: #121314; font-family: B, sans-serif; font-weight: 800; padding: 28px 32px }
.grid { display: grid; grid-template-columns: repeat(5, 1fr); grid-template-rows: 1fr 1fr; gap: 16px; height: 100% }
.t { border-radius: 22px; padding: 14px 18px; font-size: 34px; line-height: 1; display: flex; flex-direction: column; justify-content: space-between }
.on { background: ${colour}; color: #121314 }
.on small { font-size: 22px; font-weight: 700; opacity: .75 }
.off { border: 3px dashed #4A5057; color: #6B727A }
.off small { font-size: 22px; font-weight: 700; color: ${colour} }
.reward { height: 100%; border-radius: 28px; background: ${colour}; color: #121314; padding: 30px 38px; display: flex; flex-direction: column; justify-content: space-between }
.reward .top { display: flex; justify-content: space-between; font-size: 30px }
.reward .big { font-size: 96px; line-height: .95; letter-spacing: -2px }
</style></head><body>${body}</body></html>`

const tiles = n => `<div class="grid">${Array.from({ length: PER_CARD }, (_, i) => {
  const last = i === PER_CARD - 1
  return i < n
    ? `<div class="t on"><span>${i + 1}</span><small>${last ? 'Free' : 'Stamped'}</small></div>`
    : `<div class="t off"><span>${i + 1}</span><small>${last ? 'Free' : ''}</small></div>`
}).join('')}</div>`

const reward = `<div class="reward"><div class="top"><span>Card complete</span><span>READY</span></div><div class="big">One on us</div></div>`

mkdirSync('public/wallet', { recursive: true })
const browser = await chromium.launch()
const tab = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })
for (const [level, colour] of Object.entries(LEVELS)) {
  for (let n = 0; n <= PER_CARD; n++) {
    await tab.setContent(page(colour, tiles(n)))
    await tab.evaluate(() => document.fonts.ready)
    await tab.screenshot({ path: `public/wallet/strip-${level}-${n}.png` })
  }
  await tab.setContent(page(colour, reward))
  await tab.evaluate(() => document.fonts.ready)
  await tab.screenshot({ path: `public/wallet/strip-${level}-reward.png` })
}
await browser.close()
console.log('wallet strips written to public/wallet')
