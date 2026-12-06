// Renders the app icon from its SVG masters into the bitmaps electron-builder
// picks up from build/: icon.png (1024), icon.icns (macOS) and icon.ico
// (Windows). icon-small.svg draws 16 to 32 px, icon.svg everything larger.
// It also renders the menu bar icon into build/tray/, which build.mjs ships:
// tray.svg and tray-dot.svg as macOS template images, and the small icon
// (with a red dot) for the Windows and Linux notification area.
//
//   node scripts/icon.mjs
//
// Needs a Chromium for playwright-core (`npx playwright install chromium`),
// or one named by CHROME_PATH.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const dir = join(import.meta.dirname, '..', 'build')
const masters = {
  large: readFileSync(join(dir, 'icon.svg'), 'utf8'),
  small: readFileSync(join(dir, 'icon-small.svg'), 'utf8'),
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH })
const page = await browser.newPage()
const png = {}
for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
  const svg = masters[size <= 32 ? 'small' : 'large']
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(
    `<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
  )
  png[size] = await page.screenshot({ omitBackground: true })
}

// Each at 1x and @2x, which nativeImage.createFromPath picks up by name.
const trayDir = join(dir, 'tray')
mkdirSync(trayDir, { recursive: true })
const dot = '<i style="position:absolute;right:0;top:0;width:44%;height:44%;border-radius:50%;background:#E53B30;box-shadow:0 0 0 1px #fff"></i>'
const trays = {
  trayTemplate: readFileSync(join(dir, 'tray.svg'), 'utf8'),
  trayDotTemplate: readFileSync(join(dir, 'tray-dot.svg'), 'utf8'),
  tray: masters.small,
  trayDot: masters.small + dot,
}
for (const [name, svg] of Object.entries(trays))
  for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
    const size = 16 * scale
    await page.setViewportSize({ width: size, height: size })
    await page.setContent(`<style>*{margin:0}body{position:relative;width:${size}px;height:${size}px}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`)
    writeFileSync(join(trayDir, `${name}${suffix}.png`), await page.screenshot({ omitBackground: true }))
  }
await browser.close()

// An ICNS file is a list of typed PNG entries; each @2x type holds the
// next size up.
const icnsTypes = [
  ['icp4', 16], ['icp5', 32], ['ic11', 32], ['icp6', 64], ['ic12', 64],
  ['ic07', 128], ['ic08', 256], ['ic13', 256], ['ic09', 512], ['ic14', 512],
  ['ic10', 1024],
]
const icnsEntries = icnsTypes.map(([type, size]) => {
  const head = Buffer.alloc(8)
  head.write(type, 0, 'ascii')
  head.writeUInt32BE(8 + png[size].length, 4)
  return Buffer.concat([head, png[size]])
})
const icnsHead = Buffer.alloc(8)
icnsHead.write('icns', 0, 'ascii')
icnsHead.writeUInt32BE(8 + icnsEntries.reduce((n, e) => n + e.length, 0), 4)

// An ICO file is a directory of PNG images; 0 in a dimension means 256.
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const icoHead = Buffer.alloc(6 + 16 * icoSizes.length)
icoHead.writeUInt16LE(1, 2)
icoHead.writeUInt16LE(icoSizes.length, 4)
let offset = icoHead.length
icoSizes.forEach((size, i) => {
  const at = 6 + 16 * i
  icoHead.writeUInt8(size % 256, at)
  icoHead.writeUInt8(size % 256, at + 1)
  icoHead.writeUInt16LE(1, at + 4)
  icoHead.writeUInt16LE(32, at + 6)
  icoHead.writeUInt32LE(png[size].length, at + 8)
  icoHead.writeUInt32LE(offset, at + 12)
  offset += png[size].length
})

writeFileSync(join(dir, 'icon.png'), png[1024])
writeFileSync(join(dir, 'icon.icns'), Buffer.concat([icnsHead, ...icnsEntries]))
writeFileSync(join(dir, 'icon.ico'), Buffer.concat([icoHead, ...icoSizes.map((s) => png[s])]))
