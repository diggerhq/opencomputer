// Draws the phone app's icons from the desktop icon's O (desktop/build/icon.svg):
// full-bleed for iOS, layered and legacy for Android.
//
//   node scripts/icon.mjs
//
// Uses desktop's playwright-core; a Chromium can be named by CHROME_PATH.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(new URL('../../desktop/package.json', import.meta.url))('playwright-core')
const at = (p) => fileURLToPath(new URL(p, import.meta.url))
const d = /<path [^>]*fill-rule="evenodd" d="([^"]+)"/.exec(readFileSync(at('../../desktop/build/icon.svg'), 'utf8'))[1]

// The O on its 32-unit grid, centred at 16,16, with `share` of the canvas for the grid.
const mark = (share) => {
  const s = (100 * share) / 32
  return `<path transform="translate(${50 - 16 * s} ${50 - 16 * s}) scale(${s})" fill="#161513" fill-rule="evenodd" d="${d}"/>`
}
const svg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="p" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFEFC"/><stop offset="1" stop-color="#F2EEE7"/></linearGradient></defs>${inner}</svg>`
const full = svg(`<rect width="100" height="100" fill="url(#p)"/>${mark(0.9)}`)
const rounded = svg(`<rect x="4" y="4" width="92" height="92" rx="20" fill="url(#p)"/>${mark(0.82)}`)
const round = svg(`<circle cx="50" cy="50" r="47" fill="url(#p)"/>${mark(0.78)}`)
// Android shows the middle 72 of 108 dp of the foreground, cut to the launcher's shape.
const foreground = svg(mark(0.56))

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
const page = await browser.newPage()
const draw = async (source, size, path, clear = true) => {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`)
  writeFileSync(at(path), await page.screenshot({ omitBackground: clear }))
}
// The App Store takes no transparency.
await draw(full, 1024, '../ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', false)
const res = '../android/app/src/main/res'
for (const [density, x] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
  await draw(rounded, 48 * x, `${res}/mipmap-${density}/ic_launcher.png`)
  await draw(round, 48 * x, `${res}/mipmap-${density}/ic_launcher_round.png`)
  await draw(foreground, 108 * x, `${res}/mipmap-${density}/ic_launcher_foreground.png`)
}
await browser.close()
