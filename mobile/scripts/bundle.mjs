// Lays out the surface's desktop build (web/dist-desktop, `npm run build:desktop`
// in web) as the app's www/, with its manifest: the same bundle the deploy
// publishes and the Mac app has built in (desktop/scripts/ui-bundle.mjs).
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { layOut } from '../../desktop/scripts/ui-bundle.mjs'

const from = fileURLToPath(new URL(process.env.OC_UI_DIR ?? '../../web/dist-desktop', import.meta.url))
const to = fileURLToPath(new URL('../www', import.meta.url))
if (!existsSync(`${from}/desktop.html`)) {
  console.error(`No surface build at ${from}: run \`npm run build:desktop\` in web first.`)
  process.exit(1)
}
const { version } = layOut(from, to)
console.log(`www/ from ${from}, version ${version}`)
