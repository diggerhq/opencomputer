// Pictures of the gallery (/gallery.html), and what differs between two sets of them. The
// Gallery job (.github/workflows/web.yml) takes one set from the base of a pull request and
// one from its head, on the same machine, and reports: nothing is kept in the repository.
//
//   node scripts/gallery-shots.mjs shoot <url> <dir>
//   node scripts/gallery-shots.mjs compare <before> <after> <out>   (prints Markdown)
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from '@playwright/test'

const [, , cmd, a, b, c] = process.argv
const VIEWS = [
  ['desktop', { width: 1280, height: 900 }],
  ['phone', { width: 390, height: 844 }],
]

const browser = await chromium.launch()
try {
  if (cmd === 'shoot') await shoot(a, b)
  else if (cmd === 'compare') await compare(a, b, c)
  else throw new Error('shoot <url> <dir> | compare <before> <after> <out>')
} finally {
  await browser.close()
}

async function shoot(url, dir) {
  fs.mkdirSync(dir, { recursive: true })
  for (const [view, viewport] of VIEWS)
    for (const look of ['app', 'dashboard'])
      for (const scheme of ['light', 'dark']) {
        const page = await browser.newPage({ viewport, colorScheme: scheme })
        await page.goto(
          `${url}/gallery.html${look === 'dashboard' ? '?dashboard' : ''}`,
          { waitUntil: 'networkidle' },
        )
        await page.evaluate(async (dark) => {
          document.documentElement.classList.toggle('dark', dark)
          await document.fonts.ready
        }, scheme === 'dark')
        // Nothing moving, no caret: the same page gives the same picture.
        await page.addStyleTag({
          content:
            '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}',
        })
        await page.screenshot({
          path: path.join(dir, `${look}-${scheme}-${view}.png`),
          fullPage: true,
        })
        // What opens over the page, each opened as a person would. A toast stays, so it is last.
        if (view === 'desktop')
          for (const part of await page.locator('[data-shot]').all()) {
            const name = await part.getAttribute('data-shot')
            await part.evaluate((el) => el.scrollIntoView({ block: 'center' }))
            if ((await part.getAttribute('data-shot-hover')) !== null)
              await part.hover()
            else await part.click()
            await page.waitForTimeout(150)
            await page.screenshot({
              path: path.join(dir, `${look}-${scheme}-open-${name}.png`),
            })
            await page.keyboard.press('Escape')
            await page.mouse.move(0, 0)
            await page.waitForTimeout(150)
          }
        await page.close()
      }
}

async function compare(before, after, out) {
  fs.mkdirSync(out, { recursive: true })
  const page = await browser.newPage()
  const url = (f) =>
    fs.existsSync(f)
      ? 'data:image/png;base64,' + fs.readFileSync(f).toString('base64')
      : null
  const rows = []
  for (const name of fs.readdirSync(after).sort()) {
    const [x, y] = [url(path.join(before, name)), url(path.join(after, name))]
    if (!x) {
      rows.push([name, 'new'])
      continue
    }
    // Compared in the browser's canvas, so no image library is needed. Where they differ is
    // painted red over a faded copy of the picture after.
    const r = await page.evaluate(
      async ([x, y]) => {
        const read = async (u) => {
          const i = new Image()
          i.src = u
          await i.decode()
          const c = document.createElement('canvas')
          c.width = i.width
          c.height = i.height
          const g = c.getContext('2d')
          g.drawImage(i, 0, 0)
          return { c, g, d: g.getImageData(0, 0, i.width, i.height) }
        }
        const A = await read(x)
        const B = await read(y)
        if (A.d.width !== B.d.width || A.d.height !== B.d.height)
          return {
            size: `${A.d.width}×${A.d.height} → ${B.d.width}×${B.d.height}`,
          }
        const p = A.d.data
        const q = B.d.data
        const o = B.g.createImageData(B.d.width, B.d.height)
        let n = 0
        for (let i = 0; i < p.length; i += 4) {
          const same =
            p[i] === q[i] && p[i + 1] === q[i + 1] && p[i + 2] === q[i + 2]
          if (!same) n++
          o.data[i] = same ? q[i] : 255
          o.data[i + 1] = same ? q[i + 1] : 0
          o.data[i + 2] = same ? q[i + 2] : 0
          o.data[i + 3] = same ? 70 : 255
        }
        if (!n) return { n }
        B.g.clearRect(0, 0, B.d.width, B.d.height)
        B.g.putImageData(o, 0, 0)
        return { n, png: B.c.toDataURL('image/png') }
      },
      [x, y],
    )
    if (r.size) rows.push([name, `its size changed (${r.size})`])
    else if (r.n) {
      fs.writeFileSync(
        path.join(out, name),
        Buffer.from(r.png.split(',')[1], 'base64'),
      )
      rows.push([name, `${r.n.toLocaleString('en')} pixels differ`])
    } else rows.push([name, null])
  }
  const changed = rows.filter(([, what]) => what)
  console.log('## Gallery\n')
  if (!changed.length) {
    console.log(`No pixel moved in ${rows.length} pictures of the gallery.`)
    return
  }
  console.log(
    `${changed.length} of ${rows.length} pictures of the gallery differ from the base. This does not block a merge: check that each is meant.\n`,
  )
  console.log('| Picture | What |\n|---|---|')
  for (const [name, what] of changed) console.log(`| \`${name}\` | ${what} |`)
  console.log(
    '\nThe pictures before and after, and where they differ in red, are in the `gallery` artifact of this run.',
  )
}
